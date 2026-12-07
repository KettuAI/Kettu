// @ts-check
// Builds kettu-gateway with Go (CGO_ENABLED=0, standard library only) and places it in the
// destination directory. On macOS, builds a universal binary (arm64 + x64) by default unless
// --arch selects a single slice.

import { spawnSync } from 'node:child_process'
import console from 'node:console'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const BASE_NAME = 'kettu-gateway'
const SAFE_BINARY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const OS_MAP = {
  darwin: 'darwin',
  linux: 'linux',
  win32: 'windows',
  windows: 'windows',
}
const ARCH_MAP = {
  arm64: 'arm64',
  x64: 'amd64',
  amd64: 'amd64',
}

/**
 * @param {string[]} argv
 * @returns {{
 *   destination: string
 *   targetOS: 'darwin' | 'linux' | 'windows'
 *   targetArch: 'arm64' | 'amd64' | 'universal'
 *   outputName: string
 * } | null}
 */
function parseArgs(argv) {
  /** @type {string | null} */
  let destination = null
  /** @type {string | null} */
  let osArg = null
  /** @type {string | null} */
  let archArg = null
  let universal = false
  /** @type {string | null} */
  let nameArg = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--universal') {
      universal = true
    } else if (arg === '--os') {
      osArg = argv[++i] ?? null
      if (!osArg) return null
    } else if (arg.startsWith('--os=')) {
      osArg = arg.slice('--os='.length)
    } else if (arg === '--arch') {
      archArg = argv[++i] ?? null
      if (!archArg) return null
    } else if (arg.startsWith('--arch=')) {
      archArg = arg.slice('--arch='.length)
    } else if (arg === '--name') {
      nameArg = argv[++i] ?? null
      if (!nameArg || !SAFE_BINARY_NAME.test(nameArg) || nameArg.includes('..')) return null
    } else if (arg.startsWith('--name=')) {
      nameArg = arg.slice('--name='.length)
      if (!nameArg || !SAFE_BINARY_NAME.test(nameArg) || nameArg.includes('..')) return null
    } else if (arg.startsWith('-')) {
      return null
    } else if (destination === null) {
      destination = arg
    } else {
      return null
    }
  }

  if (!destination) return null

  const rawOS = osArg ?? process.platform
  const targetOS = /** @type {'darwin' | 'linux' | 'windows' | undefined} */ (
    OS_MAP[/** @type {keyof typeof OS_MAP} */ (rawOS)]
  )
  if (!targetOS) return null

  /** @type {'arm64' | 'amd64' | 'universal'} */
  let targetArch
  if (universal || archArg === 'universal') {
    if (targetOS !== 'darwin') return null
    targetArch = 'universal'
  } else if (archArg) {
    const mapped = /** @type {'arm64' | 'amd64' | undefined} */ (
      ARCH_MAP[/** @type {keyof typeof ARCH_MAP} */ (archArg)]
    )
    if (!mapped) return null
    targetArch = mapped
  } else if (targetOS === 'darwin' && process.platform === 'darwin') {
    targetArch = 'universal'
  } else {
    const mapped = /** @type {'arm64' | 'amd64' | undefined} */ (
      ARCH_MAP[/** @type {keyof typeof ARCH_MAP} */ (process.arch)]
    )
    if (!mapped) return null
    targetArch = mapped
  }

  const defaultName = targetOS === 'windows' ? `${BASE_NAME}.exe` : BASE_NAME
  return {
    destination,
    targetOS,
    targetArch,
    outputName: nameArg ?? defaultName,
  }
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
function readVersion(repoRoot) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
    if (typeof pkg.version === 'string' && pkg.version.trim() !== '') {
      return pkg.version.trim()
    }
  } catch {
    // Fall back to dev when invoked outside a full repo layout.
  }
  return 'dev'
}

/**
 * @param {string} moduleDir
 * @param {string} goos
 * @param {string} goarch
 * @param {string} version
 * @param {string} outFile
 */
function goBuild(moduleDir, goos, goarch, version, outFile) {
  const ldflags = `-s -w -X main.version=${version}`
  const result = spawnSync('go', ['build', '-trimpath', '-ldflags', ldflags, '-o', outFile, '.'], {
    cwd: moduleDir,
    stdio: 'inherit',
    shell: false,
    env: {
      ...process.env,
      CGO_ENABLED: '0',
      GOOS: goos,
      GOARCH: goarch,
    },
  })
  if (result.error) {
    if (/** @type {NodeJS.ErrnoException} */ (result.error).code === 'ENOENT') {
      console.error(`go was not found on PATH; install Go to build ${BASE_NAME}`)
    } else {
      console.error(`running go failed: ${result.error.message}`)
    }
    return 1
  }
  if (result.status !== 0) {
    console.error(`${BASE_NAME}: go build failed for ${goos}/${goarch}`)
    return result.status ?? 1
  }
  return 0
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (!parsed) {
    console.error(
      'usage: node native/gateway/build.mjs <destination directory> [--os <darwin|linux|windows>] [--arch <arm64|x64|universal>] [--universal] [--name <filename>]',
    )
    return 2
  }

  const { destination, targetOS, targetArch, outputName } = parsed
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  const repoRoot = path.resolve(moduleDir, '..', '..')
  const version = readVersion(repoRoot)

  const work = mkdtempSync(path.join(tmpdir(), `${BASE_NAME}-`))
  try {
    const built = path.join(work, outputName)
    if (targetArch === 'universal') {
      const arm64Out = path.join(work, `${BASE_NAME}-arm64`)
      const amd64Out = path.join(work, `${BASE_NAME}-amd64`)
      const armStatus = goBuild(moduleDir, 'darwin', 'arm64', version, arm64Out)
      if (armStatus !== 0) return armStatus
      const amdStatus = goBuild(moduleDir, 'darwin', 'amd64', version, amd64Out)
      if (amdStatus !== 0) return amdStatus

      const lipo = spawnSync('lipo', ['-create', '-output', built, arm64Out, amd64Out], {
        stdio: 'inherit',
        shell: false,
      })
      if (lipo.error) {
        if (/** @type {NodeJS.ErrnoException} */ (lipo.error).code === 'ENOENT') {
          console.error(`${BASE_NAME}: lipo is required to assemble a universal macOS binary`)
        } else {
          console.error(`${BASE_NAME}: running lipo failed: ${lipo.error.message}`)
        }
        return 1
      }
      if (lipo.status !== 0) {
        console.error(`${BASE_NAME}: lipo failed`)
        return lipo.status ?? 1
      }
    } else {
      const status = goBuild(moduleDir, targetOS, targetArch, version, built)
      if (status !== 0) return status
    }

    const target = path.join(path.resolve(destination), outputName)
    mkdirSync(path.dirname(target), { recursive: true })
    // Write to a sibling temp file and rename so an in-use binary is never overwritten in place.
    const fresh = `${target}.new`
    copyFileSync(built, fresh)
    chmodSync(fresh, 0o755)
    renameSync(fresh, target)
    console.log(`${outputName} (${targetOS}/${targetArch}) -> ${target}`)
    return 0
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

process.exitCode = main()
