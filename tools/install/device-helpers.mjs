// Puts the app's helpers in a folder, `out/helpers` by default: scrcpy's server for Android,
// downloaded at a pinned version and checked by its SHA-256, the MCP bridge and kettu-core on every
// system, and on macOS the two iOS helpers, all built from `native/`; beside the folder go macOS's Dock tile
// plug-in and process addon. Dynamic Island (`sh.kettu.dynamic-island`)
// lives and releases independently in `KettuAI/plugins`. The release run calls this before
// packaging, which ships the folder as the app's `helpers` resource; `pnpm fetch:device-helpers`
// does the same for development. The protocol bridge is no helper: it is downloaded when a provider
// needs it, and `pnpm build:bridge` builds one for development.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { download } from './download.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = path.resolve(process.argv[2] ?? path.join(root, 'out', 'helpers'))

const SCRCPY_VERSION = '5.1'
const SCRCPY_SHA256 = '7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739'
const SCRCPY_URL = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION}`

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function scrcpyServer() {
  const file = path.join(out, 'scrcpy-server')
  const existing = await readFile(file).catch(() => null)
  if (existing && sha256(existing) === SCRCPY_SHA256) {
    console.log('scrcpy-server: already in place')
    return
  }
  const bytes = await download(SCRCPY_URL, { sha256: SCRCPY_SHA256 })
  await writeFile(`${file}.partial`, bytes)
  await rename(`${file}.partial`, file)
  // helperPath only takes executable files; the server is pushed to the device, never run here.
  await chmod(file, 0o755)
  console.log(`scrcpy-server: v${SCRCPY_VERSION} checked and saved`)
}

function build(helper, destination = out) {
  const script = path.join(root, 'native', helper, 'build.mjs')
  const result = spawnSync(process.execPath, [script, destination], { stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`${helper}: build failed`)
}

await mkdir(out, { recursive: true })
await scrcpyServer()
// Without the bridge, agents that speak only stdio get commands to run themselves, as before, so
// a build where it fails still ships; the warning shows on the release run.
try {
  build('mcp-bridge')
} catch (error) {
  console.log(`::warning::${error.message}; the app ships without the MCP bridge`)
}
try {
  build('browser-host')
} catch (error) {
  console.log(`::warning::${error.message}; the app ships without the browser extension host`)
}
// Switched off for now, and without it the host's own threads do its work, so neither does this one
// stop a build.
try {
  build('core')
} catch (error) {
  console.log(`::warning::${error.message}; the app ships without kettu-core`)
}
if (process.platform === 'darwin') {
  build('ios-usb-capture')
  build('ios-device')
  build('dock-tile-plugin', path.join(path.dirname(out), 'dock-tile'))
  build('process-control', path.join(path.dirname(out), 'process-control'))
}
