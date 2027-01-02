// @ts-check
// A step of electron-builder's afterPack hook. It starts the packed Windows app once, so the app
// leaves the code V8 compiled of its scripts in its own resources (src/main/compile-cache.ts) and the
// installer brings it along: the first start of a version need not compile it again.
//
// It opens a window, and takes a computer of the kind the app is for, so only CI does it. An app
// without the code only starts slower once, so what goes wrong here is told and stops no build.

import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** builder-util's numbers for the kinds of computer the Windows app is for. */
const ARCHS = new Map([
  [1, 'x64'],
  [3, 'arm64'],
])
/** Each process of the app writes its code 20 s after it started, the host soon after the app. */
const SETTLED_MS = 8_000
const LIMIT_MS = 90_000
const RELEASE_MS = 30_000

/**
 * The files Node.js keeps in `cache`, each with its size. It keeps them in a folder of its own.
 *
 * @param {string} cache
 * @returns {{ name: string, size: number }[]}
 */
function kept(cache) {
  return readdirSync(cache, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.parentPath !== cache)
    .map((entry) => {
      const size = statSync(path.join(entry.parentPath, entry.name), {
        throwIfNoEntry: false,
      })?.size
      return { name: entry.name, size: size ?? 0 }
    })
}

/**
 * @param {import('node:child_process').ChildProcess} app
 * @param {string} cache
 */
async function untilKept(app, cache) {
  const start = Date.now()
  let last = ''
  let since = start
  while (Date.now() - start < LIMIT_MS) {
    await sleep(500)
    if (app.exitCode !== null) throw new Error(`the app quit with ${app.exitCode}`)
    const now = JSON.stringify(kept(cache))
    if (now !== last) {
      last = now
      since = Date.now()
    } else if (now !== '[]' && Date.now() - since > SETTLED_MS) return
  }
  throw new Error(`the app kept nothing in ${LIMIT_MS / 1000} s`)
}

/**
 * Ends the app and waits until Windows lets go of its program, which is edited and signed next.
 *
 * @param {import('node:child_process').ChildProcess} app
 * @param {string} program
 */
async function end(app, program) {
  try {
    execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' })
  } catch {
    // It ended by itself.
  }
  for (const start = Date.now(); ; await sleep(250)) {
    try {
      closeSync(openSync(program, 'r+'))
      return
    } catch (error) {
      if (Date.now() - start > RELEASE_MS) throw error
    }
  }
}

/** @param {string} dir */
function remove(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  } catch {
    // Windows still holds a file of it, which does no harm where it is.
  }
}

/**
 * @param {{ electronPlatformName: string, appOutDir: string, arch: number,
 *   packager: { appInfo: { productFilename: string } } }} context
 */
export async function keepCompiledCode({ electronPlatformName, appOutDir, arch, packager }) {
  if (electronPlatformName !== 'win32') return
  if (!process.env.CI || process.platform !== 'win32' || process.arch !== ARCHS.get(arch)) {
    console.log('  • left out the compiled code  only CI on the same kind of computer makes it')
    return
  }
  const cache = path.join(appOutDir, 'resources', 'compile-cache')
  const data = mkdtempSync(path.join(tmpdir(), 'kettu-compiled-code-'))
  try {
    mkdirSync(cache)
    // Past the first run, and without an update that would take the packed app's place.
    writeFileSync(
      path.join(data, 'settings.json'),
      JSON.stringify({
        version: 1,
        onboarding: { done: true, step: 'welcome' },
        updates: { automatic: 'off' },
      }),
    )
    const program = path.join(appOutDir, `${packager.appInfo.productFilename}.exe`)
    const app = spawn(program, [`--user-data-dir=${data}`], { stdio: 'ignore' })
    await once(app, 'spawn')
    try {
      await untilKept(app, cache)
    } finally {
      await end(app, program)
    }
    for (const entry of readdirSync(cache, { withFileTypes: true })) {
      if (entry.isFile()) rmSync(path.join(cache, entry.name))
    }
    const files = kept(cache)
    const megabytes = files.reduce((sum, { size }) => sum + size, 0) / 1e6
    console.log(`  • kept the compiled code  ${files.length} files, ${megabytes.toFixed(1)} MB`)
  } catch (error) {
    remove(cache)
    const reason = error instanceof Error ? error.message : String(error)
    console.log(`::warning title=The installer has no compiled code::${reason}`)
  } finally {
    remove(data)
  }
}
