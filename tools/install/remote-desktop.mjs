// @ts-check
// Fetches the program that captures the screen and sends input for Remote Desktop into
// resources/remote-desktop/. The download is pinned to its release and checked against its SHA-256,
// and is not run. The release run calls it before the build; in a checkout,
// `pnpm fetch:remote-desktop`. A platform without a program has no Remote Desktop to offer, only
// other computers' screens to show.
//
// Usage: node tools/install/remote-desktop.mjs [--platform darwin|win32|linux] [--arch arm64|x64]

import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { download } from './download.mjs'

const VERSION = '1.1.2'
const RELEASE = `https://github.com/KettuAI/plugins/releases/download/remote-desktop-v${VERSION}`

// One universal program for both Mac architectures.
const MAC = {
  asset: 'kettu-remote-desktop-darwin-universal',
  sha256: 'b2beae9d157da037c5b1455ac2653fa967b75e744b1d01e0bcba2e1142e24538',
}
/** @type {Record<string, { asset: string, sha256: string }>} */
const PROGRAMS = {
  'darwin-arm64': MAC,
  'darwin-x64': MAC,
  'win32-x64': {
    asset: 'kettu-remote-desktop-win32-x64.exe',
    sha256: '3e801b172b145a7d003d23c2633bf36ff4470fb5b5aaac2ee190c8b03627808b',
  },
}

// The licenses of the packages the program is built from. The app's third-party notices carry them.
const NOTICES = {
  url: 'https://raw.githubusercontent.com/KettuAI/plugins/478091fa9c824a8f5be77e2cf51cb6cc0f40bce0/remote-desktop/THIRD_PARTY_NOTICES.txt',
  file: 'THIRD_PARTY_NOTICES.txt',
  sha256: '96e79c33ac6937cd619a3e22750294018a6dbf8596ccf6582c8bebdbf2c7980f',
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = join(root, 'resources', 'remote-desktop')

const { values } = parseArgs({
  options: { platform: { type: 'string' }, arch: { type: 'string' } },
})
const platform = values.platform ?? process.platform
const key = `${platform}-${values.arch ?? process.arch}`
const program = PROGRAMS[key]
const target = join(out, `kettu-remote-desktop${platform === 'win32' ? '.exe' : ''}`)
const stamp = `${VERSION} ${key}\n`
const stampFile = join(out, 'version')

const there = await stat(target).then(
  () => true,
  () => false,
)
if (!program) {
  // Whatever another target left there must not ship with this one.
  await rm(out, { recursive: true, force: true })
  console.log(`Remote Desktop has no program for ${key}`)
} else if (there && (await readFile(stampFile, 'utf8').catch(() => '')) === stamp) {
  console.log(`Remote Desktop's program ${VERSION} for ${key} is already in ${out}`)
} else {
  const { asset, sha256 } = program
  const [bytes, notices] = await Promise.all([
    download(`${RELEASE}/${asset}`, { sha256 }),
    download(NOTICES.url, { sha256: NOTICES.sha256 }),
  ])
  await rm(out, { recursive: true, force: true })
  await mkdir(out, { recursive: true })
  await writeFile(target, bytes)
  await writeFile(join(out, NOTICES.file), notices)
  await chmod(target, 0o755)
  await writeFile(stampFile, stamp)
  console.log(`Fetched Remote Desktop's program ${VERSION} for ${key} into ${out}`)
}
