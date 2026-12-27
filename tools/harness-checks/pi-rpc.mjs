// Advisory RPC smoke check for Pi (`@earendil-works/pi-coding-agent`): installs the latest npm
// release without install scripts into an isolated temp directory, checks `--version`, starts
// `pi --mode rpc --no-session` without credentials, and verifies `get_state`,
// `get_available_models`, and `get_commands`. Results stay in the advisory drift report and never
// enter `harness-checks.json`.

import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { brief, CheckFailure, expect, harnessEnv, Log, runProgram } from './common.mjs'
import { isInternalDevVersion } from './drift-logic.mjs'

const HANDSHAKE_TIMEOUT_MS = 60_000

/**
 * Runs the credential-free Pi RPC advisory check against the latest published version of Pi's npm
 * package. Returns an advisory result entry, or null when npm metadata could not be reached.
 */
export async function checkPiRpc(def, kettu, { now = new Date(), fetchNpmLatest }) {
  const pkg = def?.installs?.npm
  if (!pkg) return null
  let npmInfo
  try {
    npmInfo = await fetchNpmLatest(pkg)
  } catch (error) {
    console.log(`::warning::pi advisory: could not read ${pkg} from npm: ${error.message}`)
    return null
  }
  const version = npmInfo?.latest ?? null
  if (!version || isInternalDevVersion(version)) {
    console.log(`::warning::pi advisory: ${pkg} has no usable latest version (${brief(version)})`)
    return null
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-harness-pi-advisory-'))
  const log = new Log(dir)
  const home = path.join(dir, 'home')
  const work = path.join(dir, 'work')
  let step = 'install'
  const started = Date.now()
  log.add(
    `${def.name} ${version} (${pkg}), checked on ${process.platform}-${process.arch} with Node.js ${process.versions.node}`,
  )
  let failure = null
  try {
    await mkdir(work, { recursive: true })
    const npm = await kettu.findCommand('npm', {
      platform: process.platform,
      env: process.env,
      isExecutable: (file) => kettu.isExecutableFile(file, process.platform),
    })
    expect(npm, 'npm is not on PATH')
    log.add(`npm install ${pkg}@${version}`)
    const install = await kettu.installAdapter({
      root: path.join(dir, 'installs'),
      agentId: 'pi',
      package: pkg,
      version,
      npm,
      nodeVersion: process.versions.node,
      platform: process.platform,
      env: process.env,
      timeoutMs: 10 * 60_000,
    })
    log.add(`installed ${install.entry}`)

    const env = await harnessEnv(home)
    step = 'version'
    const printed = (
      await runProgram(process.execPath, [install.entry, '--version'], { cwd: work, env, log })
    ).trim()
    const parsedVersion = kettu.normalizeVersion(printed.split(/\s+/).at(-1) ?? printed)
    log.add(`pi --version: ${printed}`)
    expect(parsedVersion === version, `pi --version printed ${brief(printed)}, expected ${version}`)

    step = 'handshake'
    await verifyPiRpcHandshake(install.entry, { cwd: work, env, log })
  } catch (error) {
    if (error instanceof TypeError || error instanceof ReferenceError) throw error
    failure = error
    log.add(error?.message ?? String(error))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }

  const seconds = Math.round((Date.now() - started) / 1000)
  log.add(failure ? `Failed at ${step} after ${seconds} s` : `Passed in ${seconds} s`)
  console.log(`advisory pi (${version}): ${failure ? `fail at ${step}` : 'pass'} (${seconds} s)`)
  return {
    harness: def.id,
    name: def.name,
    kind: 'pi-rpc',
    package: pkg,
    version,
    url: null,
    status: failure ? 'fail' : 'pass',
    step: failure ? step : null,
    detail: failure
      ? (failure.message ?? String(failure))
      : `pi --mode rpc handshake passed on ${version}`,
    log: log.tail(),
    checkedAt: now.toISOString(),
  }
}

/** Spawns `pi --mode rpc --no-session` and validates its core startup RPC commands. */
async function verifyPiRpcHandshake(entry, { cwd, env, log }) {
  const args = [entry, '--mode', 'rpc', '--no-session']
  log.add(`$ node ${args.slice(1).join(' ')}`)
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const pending = new Map()
  let exit = null
  let buffer = ''
  let stderr = ''
  let nextId = 1

  const settle = (message) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer)
      reject(new CheckFailure(message))
    }
    pending.clear()
  }

  child.on('error', (error) => {
    exit = `could not start: ${error.message}`
    settle(`pi ${exit}`)
  })
  child.on('exit', (code, signal) => {
    exit = signal ? `was stopped by ${signal}` : `exited with code ${code}`
    settle(`pi ${exit} before it answered`)
  })
  child.stdin.on('error', () => {})
  child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text))
  child.stdout.setEncoding('utf8').on('data', (text) => {
    buffer += text
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        log.add(`(not JSON) ${line.slice(0, 300)}`)
        continue
      }
      if (
        message?.type === 'response' &&
        typeof message.id === 'string' &&
        pending.has(message.id)
      ) {
        const entry = pending.get(message.id)
        pending.delete(message.id)
        clearTimeout(entry.timer)
        entry.resolve(message)
      }
    }
  })

  const request = (type, timeoutMs = HANDSHAKE_TIMEOUT_MS) => {
    if (exit) return Promise.reject(new CheckFailure(`pi ${exit}`))
    const id = `k${nextId++}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new CheckFailure(`${type} had no answer within ${timeoutMs / 1000} s`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ id, type })}\n`)
    })
  }

  try {
    const state = await request('get_state')
    expect(state.success === true, `get_state failed: ${brief(state)}`)
    expect(
      typeof state.data?.sessionId === 'string' &&
        typeof state.data?.thinkingLevel === 'string' &&
        typeof state.data?.isStreaming === 'boolean',
      `get_state returned unexpected shape: ${brief(state.data)}`,
    )
    log.add(
      `get_state: sessionId=${state.data.sessionId}, thinkingLevel=${state.data.thinkingLevel}`,
    )

    const models = await request('get_available_models')
    expect(models.success === true, `get_available_models failed: ${brief(models)}`)
    expect(
      Array.isArray(models.data?.models),
      `get_available_models returned no models array: ${brief(models.data)}`,
    )
    log.add(`get_available_models: ${models.data.models.length} models`)

    const commands = await request('get_commands')
    expect(commands.success === true, `get_commands failed: ${brief(commands)}`)
    expect(
      Array.isArray(commands.data?.commands),
      `get_commands returned no commands array: ${brief(commands.data)}`,
    )
    log.add(`get_commands: ${commands.data.commands.length} commands; stops here without a sign-in`)
  } finally {
    if (!exit) {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.stdin.end()
      child.kill()
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
      await exited
      clearTimeout(timer)
    }
    if (stderr.trim()) log.add(stderr.trim())
  }
}
