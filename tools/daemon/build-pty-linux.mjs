// @ts-check
// Rebuilds node-pty's Linux native addon (`pty.node`) inside an AlmaLinux 8 (glibc 2.28) container
// against the pinned Node.js release headers so the packaged daemon and Linux AppImage satisfy
// install.sh's `glibc >= 2.28` contract (Ubuntu 20.04/22.04/24.04, WSL2, Debian 10+, RHEL 8+).
//
//   node tools/daemon/build-pty-linux.mjs [--arch x64|arm64] [--image almalinux:8]
//     [--node <folder>] [--node-out <folder>] [--out <pty.node>]

import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { downloadNode } from './package.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

export const DEFAULT_IMAGE = 'almalinux:8'
export const MAX_GLIBC_VERSION = /** @type {const} */ ([2, 28])
export const MAX_GLIBCXX_VERSION = /** @type {const} */ ([3, 4, 25])

/**
 * Maps a Node.js CPU architecture to Docker's `--platform` string for Linux.
 *
 * @param {string} arch
 * @returns {string}
 */
export function dockerPlatformForArch(arch) {
  if (arch === 'x64') return 'linux/amd64'
  if (arch === 'arm64') return 'linux/arm64'
  throw new Error(`Unsupported Linux architecture for node-pty build: ${arch}`)
}

/**
 * Compares two dot-separated numeric version tuples.
 *
 * @param {readonly number[]} a
 * @param {readonly number[]} b
 * @returns {number}
 */
export function compareVersionTuples(a, b) {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Extracts unique `GLIBC_*` and `GLIBCXX_*` symbol version strings from `readelf --version-info`.
 *
 * @param {string} readelfOutput
 * @returns {{ glibc: string[]; glibcxx: string[] }}
 */
export function parseElfSymbolVersions(readelfOutput) {
  /** @type {Set<string>} */
  const glibc = new Set()
  /** @type {Set<string>} */
  const glibcxx = new Set()
  const re = /\b(GLIBC|GLIBCXX)_(\d+(?:\.\d+)+)\b/g
  let match
  while ((match = re.exec(readelfOutput)) !== null) {
    const family = match[1]
    const version = match[2]
    if (!version) continue
    if (family === 'GLIBC') glibc.add(version)
    else if (family === 'GLIBCXX') glibcxx.add(version)
  }
  const sortVersions = (/** @type {Set<string>} */ values) =>
    [...values].sort((a, b) =>
      compareVersionTuples(a.split('.').map(Number), b.split('.').map(Number)),
    )
  return { glibc: sortVersions(glibc), glibcxx: sortVersions(glibcxx) }
}

/**
 * Verifies that every `GLIBC_*` and `GLIBCXX_*` version referenced by the ELF addon stays within
 * the daemon's minimum Linux ABI ceiling (`GLIBC_2.28`, `GLIBCXX_3.4.25`).
 *
 * @param {string} readelfOutput
 * @param {{ maxGlibc?: readonly number[]; maxGlibcxx?: readonly number[] }} [limits]
 * @returns {{ maxGlibc: string; maxGlibcxx: string | null }}
 */
export function verifyElfSymbolVersions(readelfOutput, limits = {}) {
  const maxGlibcLimit = limits.maxGlibc ?? MAX_GLIBC_VERSION
  const maxGlibcxxLimit = limits.maxGlibcxx ?? MAX_GLIBCXX_VERSION
  const { glibc, glibcxx } = parseElfSymbolVersions(readelfOutput)
  if (glibc.length === 0) {
    throw new Error('Could not find any GLIBC symbol versions in readelf output for pty.node')
  }
  const badGlibc = glibc.filter(
    (version) => compareVersionTuples(version.split('.').map(Number), maxGlibcLimit) > 0,
  )
  const badGlibcxx = glibcxx.filter(
    (version) => compareVersionTuples(version.split('.').map(Number), maxGlibcxxLimit) > 0,
  )
  if (badGlibc.length > 0 || badGlibcxx.length > 0) {
    const problems = [
      ...badGlibc.map((v) => `GLIBC_${v} (max GLIBC_${maxGlibcLimit.join('.')})`),
      ...badGlibcxx.map((v) => `GLIBCXX_${v} (max GLIBCXX_${maxGlibcxxLimit.join('.')})`),
    ]
    throw new Error(`pty.node requires incompatible Linux symbol versions: ${problems.join(', ')}`)
  }
  return {
    maxGlibc: glibc[glibc.length - 1] ?? '',
    maxGlibcxx: glibcxx.length > 0 ? (glibcxx[glibcxx.length - 1] ?? null) : null,
  }
}

/**
 * Runs a subprocess with inherited stdio and rejects on non-zero exit.
 *
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<void>}
 */
function runInherit(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${file} exited with ${signal ? `signal ${signal}` : `code ${code}`}`))
    })
  })
}

/**
 * Rebuilds Linux `pty.node` inside a glibc 2.28 container and verifies its ELF ABI versions.
 *
 * @param {{
 *   root?: string,
 *   arch?: string,
 *   image?: string,
 *   node?: string | null,
 *   nodeOut?: string | null,
 *   out?: string | null,
 * }} [options]
 */
export async function buildLinuxPty({
  root = ROOT,
  arch = process.arch,
  image = DEFAULT_IMAGE,
  node = null,
  nodeOut = null,
  out = null,
} = {}) {
  const dockerPlatform = dockerPlatformForArch(arch)
  const rootRequire = createRequire(path.join(root, 'package.json'))
  const nodePtyDir = realpathSync(path.dirname(rootRequire.resolve('node-pty/package.json')))
  const ptyRequire = createRequire(path.join(nodePtyDir, 'package.json'))
  const nodeAddonApiDir = realpathSync(
    path.dirname(ptyRequire.resolve('node-addon-api/package.json')),
  )
  const targetPath = out ?? path.join(nodePtyDir, 'build', 'Release', 'pty.node')

  const stage = await mkdtemp(path.join(os.tmpdir(), 'kettu-pty-linux-'))
  try {
    let nodeDir = node
    if (!nodeDir) {
      const nodeParent = nodeOut ? path.dirname(path.resolve(nodeOut)) : stage
      await mkdir(nodeParent, { recursive: true })
      const downloaded = await downloadNode('linux', arch, stage)
      if (nodeOut) {
        const resolvedOut = path.resolve(nodeOut)
        await rm(resolvedOut, { recursive: true, force: true })
        await cp(downloaded, resolvedOut, { recursive: true })
        nodeDir = resolvedOut
      } else {
        nodeDir = downloaded
      }
    }
    if (!existsSync(path.join(nodeDir, 'bin', 'node'))) {
      throw new Error(`Node.js binary is missing in ${nodeDir}`)
    }
    if (!existsSync(path.join(nodeDir, 'include', 'node', 'node_api.h'))) {
      throw new Error(`Node-API headers are missing in ${nodeDir}`)
    }

    const srcStage = path.join(stage, 'src')
    const outStage = path.join(stage, 'out')
    await mkdir(path.join(srcStage, 'node_modules'), { recursive: true })
    await mkdir(outStage, { recursive: true })
    for (const file of ['package.json', 'binding.gyp']) {
      await copyFile(path.join(nodePtyDir, file), path.join(srcStage, file))
    }
    await cp(path.join(nodePtyDir, 'src'), path.join(srcStage, 'src'), { recursive: true })
    await cp(nodeAddonApiDir, path.join(srcStage, 'node_modules', 'node-addon-api'), {
      recursive: true,
      dereference: true,
    })

    const containerScript = [
      'set -euo pipefail',
      // Node 24's common.gypi passes -std=gnu++20, which AlmaLinux 8's stock GCC 8.5 rejects.
      // gcc-toolset-12 matches Node 24's own RHEL 8 toolchain: supports gnu++20 while linking
      // dynamically only against system glibc 2.28 and GLIBCXX_3.4.25 (via libstdc++_nonshared.a).
      'dnf install -y --setopt=install_weak_deps=False gcc-toolset-12-gcc-c++ gcc-toolset-12-runtime make python3.11 binutils',
      'set +u; source /opt/rh/gcc-toolset-12/enable; set -u',
      'export PATH="/node/bin:$PATH"',
      'export CC=/opt/rh/gcc-toolset-12/root/usr/bin/gcc CXX=/opt/rh/gcc-toolset-12/root/usr/bin/g++',
      'cp -a /src /tmp/node-pty',
      'cd /tmp/node-pty',
      'PYTHON="$(command -v python3.11 || command -v python3.12 || command -v python3)"',
      'HOME=/tmp PYTHON="$PYTHON" /node/bin/node /node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --nodedir=/node --release',
      'readelf --version-info --wide build/Release/pty.node > /out/pty.version-info.txt',
      "/node/bin/node -e \"const pty = require('./build/Release/pty.node'); if (typeof pty.fork !== 'function') throw new Error('pty.fork missing')\"",
      'cp build/Release/pty.node /out/pty.node',
      'if [ -n "${HOST_UID:-}" ] && [ -n "${HOST_GID:-}" ]; then chown "$HOST_UID:$HOST_GID" /out/pty.node /out/pty.version-info.txt; fi',
    ].join('\n')

    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : ''
    const gid = typeof process.getgid === 'function' ? String(process.getgid()) : ''
    const dockerArgs = [
      'run',
      '--rm',
      '--platform',
      dockerPlatform,
      '-v',
      `${srcStage}:/src:ro`,
      '-v',
      `${path.resolve(nodeDir)}:/node:ro`,
      '-v',
      `${outStage}:/out`,
      ...(uid && gid ? ['-e', `HOST_UID=${uid}`, '-e', `HOST_GID=${gid}`] : []),
      image,
      'bash',
      '-euo',
      'pipefail',
      '-c',
      containerScript,
    ]
    await runInherit('docker', dockerArgs)

    const versionInfo = await readFile(path.join(outStage, 'pty.version-info.txt'), 'utf8')
    const verified = verifyElfSymbolVersions(versionInfo)
    await mkdir(path.dirname(targetPath), { recursive: true })
    await copyFile(path.join(outStage, 'pty.node'), targetPath)
    return { targetPath, nodeDir, ...verified }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      arch: { type: 'string' },
      image: { type: 'string' },
      node: { type: 'string' },
      'node-out': { type: 'string' },
      out: { type: 'string' },
    },
  })
  const result = await buildLinuxPty({
    arch: values.arch ?? process.arch,
    image: values.image ?? DEFAULT_IMAGE,
    node: values.node ? path.resolve(values.node) : null,
    nodeOut: values['node-out'] ? path.resolve(values['node-out']) : null,
    out: values.out ? path.resolve(values.out) : null,
  })
  console.log(
    `Built Linux pty.node at ${result.targetPath} (max GLIBC_${result.maxGlibc}${result.maxGlibcxx ? `, max GLIBCXX_${result.maxGlibcxx}` : ''})`,
  )
}
