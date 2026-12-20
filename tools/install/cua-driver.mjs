// @ts-check
// Fetches Cua Driver's `cua-driver` program, which computer use runs, for one platform and
// architecture into resources/cua-driver/, with Cua's license and third-party notices for the
// notices file. Every download is pinned to the release and checked against its SHA-256 before it
// is used, and nothing downloaded is run. The release run calls it before the build; in a checkout,
// `pnpm fetch:cua-driver`. No dependencies beyond the system's tar, and lipo on macOS.
//
// Usage: node tools/install/cua-driver.mjs [--platform darwin|win32|linux] [--arch arm64|x64]

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const VERSION = '0.79.3'
const RELEASE = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${VERSION}`
/** The commit the release's tag names, for its license files. */
const COMMIT = 'eef1c31fdd28bd0d842539c8e2a903ccd8b0619c'
const SOURCE = `https://raw.githubusercontent.com/trycua/cua/${COMMIT}`

/** @type {Record<string, { asset: string, sha256: string, lipo?: string }>} */
const PROGRAMS = {
  // One universal program for both Mac architectures, cut down to the target's.
  'darwin-arm64': {
    asset: `cua-driver-rs-${VERSION}-darwin-universal-binary.tar.gz`,
    sha256: '0988f1818c5c0f1be0cb559123842f2721e19a8af76c01ec3bd7a3472c6a44e8',
    lipo: 'arm64',
  },
  'darwin-x64': {
    asset: `cua-driver-rs-${VERSION}-darwin-universal-binary.tar.gz`,
    sha256: '0988f1818c5c0f1be0cb559123842f2721e19a8af76c01ec3bd7a3472c6a44e8',
    lipo: 'x86_64',
  },
  'linux-x64': {
    asset: `cua-driver-rs-${VERSION}-linux-x86_64-binary.tar.gz`,
    sha256: '31b8f9d647087e6e6902b486f742610f17c8776c817e365085ddf71525389bb0',
  },
  'linux-arm64': {
    asset: `cua-driver-rs-${VERSION}-linux-arm64-binary.tar.gz`,
    sha256: 'eaf1479eb9804438527b3f0d614f5dd3b42fc2bce2946177081a31de293334d4',
  },
  'win32-x64': {
    asset: `cua-driver-rs-${VERSION}-windows-x86_64-binary.zip`,
    sha256: '667966bce189e6fe86032096f5a632bdc05508064a04062476e77a15aa01c10d',
  },
  'win32-arm64': {
    asset: `cua-driver-rs-${VERSION}-windows-arm64-binary.zip`,
    sha256: 'a8d774c838ab3aae1858012cc6c5e22884d52e145801f28f1aa8b15b192bf508',
  },
}

const NOTICES = [
  {
    url: `${SOURCE}/LICENSE.md`,
    file: 'LICENSE.md',
    sha256: 'c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9',
  },
  {
    url: `${SOURCE}/libs/cua-driver/rust/THIRD_PARTY_NOTICES.md`,
    file: 'THIRD_PARTY_NOTICES.md',
    sha256: '86c61ad1c9e8067994e6df89e50497dd70b83e8a82fd6d43b2e197814f4bd6fc',
  },
]

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = join(root, 'resources', 'cua-driver')

/** @param {Buffer} bytes */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * The bytes at `url`, refused unless they hash to `expected`.
 * @param {string} url
 * @param {string} expected
 */
async function download(url, expected) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = sha256(bytes)
  if (actual !== expected) throw new Error(`${url}: SHA-256 ${actual}, expected ${expected}`)
  return bytes
}

/**
 * @param {string} command
 * @param {string[]} args
 */
function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${result.status}`)
}

/** @param {string} path */
async function exists(path) {
  return stat(path).then(
    () => true,
    () => false,
  )
}

const { values } = parseArgs({
  options: { platform: { type: 'string' }, arch: { type: 'string' } },
})
const platform = values.platform ?? process.platform
const arch = values.arch ?? process.arch
const key = `${platform}-${arch}`
const program = PROGRAMS[key]
if (!program) throw new Error(`Cua Driver ${VERSION} has no program for ${key}`)
const name = platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
const stamp = `${VERSION} ${key}\n`
const stampFile = join(out, 'version')

if (
  (await exists(join(out, name))) &&
  (await readFile(stampFile, 'utf8').catch(() => '')) === stamp
) {
  console.log(`Cua Driver ${VERSION} for ${key} is already in ${out}`)
} else {
  const work = await mkdtemp(join(tmpdir(), 'kettu-cua-driver-'))
  try {
    const archive = join(work, program.asset)
    await writeFile(archive, await download(`${RELEASE}/${program.asset}`, program.sha256))
    const unpacked = join(work, 'unpacked')
    await mkdir(unpacked)
    // bsdtar, which macOS and Windows ship as tar, reads the Windows zip too.
    run('tar', ['-xf', archive, '-C', unpacked, name])
    const extracted = join(unpacked, name)
    if (!(await exists(extracted))) throw new Error(`${program.asset} holds no ${name}`)
    await rm(out, { recursive: true, force: true })
    await mkdir(out, { recursive: true })
    const target = join(out, name)
    if (program.lipo && process.platform === 'darwin') {
      run('lipo', [extracted, '-thin', program.lipo, '-output', target])
      // Cutting the program voids Cua's signature; packaging signs it again with the app.
      run('codesign', ['--force', '--sign', '-', target])
    } else {
      await copyFile(extracted, target)
    }
    await chmod(target, 0o755)
    for (const notice of NOTICES) {
      await writeFile(join(out, notice.file), await download(notice.url, notice.sha256))
    }
    await writeFile(stampFile, stamp)
    console.log(`Fetched Cua Driver ${VERSION} for ${key} into ${out}`)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
