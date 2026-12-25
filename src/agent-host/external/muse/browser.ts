// The browser the sign-in to Muse opens. mused takes the first one of its own list it finds, Chrome
// before all others, so it is told the user's default browser when that is one it can drive.

import { execFile } from 'node:child_process'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { findCommand, getEnv, isExecutableFile, type Env } from '../../find-command'

const TIMEOUT_MS = 5000

/** By bundle id, as Launch Services writes it: in lower case. */
const MAC_APPS: Readonly<Record<string, string>> = {
  'com.google.chrome': 'Google Chrome',
  'com.microsoft.edgemac': 'Microsoft Edge',
  'com.brave.browser': 'Brave Browser',
  'com.vivaldi.vivaldi': 'Vivaldi',
  'company.thebrowser.browser': 'Arc',
  'org.chromium.chromium': 'Chromium',
}

const WINDOWS_PROGRAMS: ReadonlySet<string> = new Set([
  'chrome.exe',
  'msedge.exe',
  'brave.exe',
  'vivaldi.exe',
  'chromium.exe',
])

/**
 * By full desktop entry name (without `.desktop`, lower-cased); the commands are tried in turn.
 * Reverse-DNS ids are also used by deb/rpm packages, so native commands on PATH are tried first;
 * Flatpak-only installs stay null because driving a sandboxed browser through mused is unverified.
 */
const LINUX_COMMANDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['google-chrome', ['google-chrome', 'google-chrome-stable']],
  ['google-chrome-stable', ['google-chrome-stable', 'google-chrome']],
  ['google-chrome-beta', ['google-chrome-beta']],
  ['google-chrome-dev', ['google-chrome-dev', 'google-chrome-unstable']],
  ['google-chrome-unstable', ['google-chrome-unstable']],
  ['com.google.chrome', ['google-chrome', 'google-chrome-stable']],
  ['com.google.chromebeta', ['google-chrome-beta']],
  ['com.google.chromedev', ['google-chrome-unstable', 'google-chrome-dev']],
  ['com.google.chromeunstable', ['google-chrome-unstable']],
  ['microsoft-edge', ['microsoft-edge', 'microsoft-edge-stable']],
  ['microsoft-edge-stable', ['microsoft-edge-stable', 'microsoft-edge']],
  ['microsoft-edge-beta', ['microsoft-edge-beta']],
  ['microsoft-edge-dev', ['microsoft-edge-dev']],
  ['com.microsoft.edge', ['microsoft-edge', 'microsoft-edge-stable']],
  ['com.microsoft.edgebeta', ['microsoft-edge-beta']],
  ['com.microsoft.edgedev', ['microsoft-edge-dev']],
  ['brave-browser', ['brave-browser', 'brave-browser-stable']],
  ['brave-browser-stable', ['brave-browser-stable', 'brave-browser']],
  ['brave-browser-beta', ['brave-browser-beta']],
  ['brave-browser-dev', ['brave-browser-dev']],
  ['brave-browser-nightly', ['brave-browser-nightly']],
  ['brave', ['brave', 'brave-browser', 'brave-browser-stable']],
  ['brave_brave', ['brave', 'brave-browser', 'brave-browser-stable']],
  ['com.brave.browser', ['brave-browser', 'brave-browser-stable', 'brave']],
  ['vivaldi', ['vivaldi', 'vivaldi-stable']],
  ['vivaldi-stable', ['vivaldi-stable', 'vivaldi']],
  ['vivaldi-snapshot', ['vivaldi-snapshot']],
  ['com.vivaldi.vivaldi', ['vivaldi', 'vivaldi-stable']],
  ['chromium', ['chromium', 'chromium-browser']],
  ['chromium-browser', ['chromium-browser', 'chromium']],
  ['chromium_chromium', ['chromium', 'chromium-browser']],
  ['org.chromium.chromium', ['chromium', 'chromium-browser']],
])

export interface DefaultBrowserOptions {
  platform: Platform
  env: Env
  home: string
  /** Runs a program of the system and answers what it printed; rejects when it fails. */
  run?: (command: string, args: string[]) => Promise<string>
  isExecutable?: (file: string) => Promise<boolean>
}

/** The program of the default browser, null when there is none that mused can drive. */
export async function defaultChromium(options: DefaultBrowserOptions): Promise<string | null> {
  const { platform, env, home, run = runWith(env) } = options
  const isExecutable = options.isExecutable ?? ((file) => isExecutableFile(file, platform))
  try {
    if (platform === 'darwin') return await onMac(home, run, isExecutable)
    if (platform === 'win32') return await onWindows(env, run, isExecutable)
    return await onLinux(env, run, isExecutable)
  } catch {
    // No default is set, or this computer has no desktop.
    return null
  }
}

type Run = NonNullable<DefaultBrowserOptions['run']>
type IsExecutable = NonNullable<DefaultBrowserOptions['isExecutable']>

async function onMac(home: string, run: Run, isExecutable: IsExecutable): Promise<string | null> {
  const folder = 'Library/Preferences/com.apple.LaunchServices'
  const file = path.posix.join(home, folder, 'com.apple.launchservices.secure.plist')
  const printed = await run('/usr/bin/plutil', ['-extract', 'LSHandlers', 'json', '-o', '-', file])
  const handlers = JSON.parse(printed) as Array<Record<string, unknown>>
  const id = handlers.find((one) => one.LSHandlerURLScheme === 'https')?.LSHandlerRoleAll
  const app = typeof id === 'string' ? MAC_APPS[id.toLowerCase()] : undefined
  if (!app) return null
  for (const root of ['/Applications', path.posix.join(home, 'Applications')]) {
    const program = path.posix.join(root, `${app}.app`, 'Contents/MacOS', app)
    if (await isExecutable(program)) return program
  }
  return null
}

async function onWindows(env: Env, run: Run, isExecutable: IsExecutable): Promise<string | null> {
  const choice =
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice'
  const id = registryText(await run('reg.exe', ['query', choice, '/v', 'ProgId']))
  if (!id || !/^[\w.-]+$/.test(id)) return null
  const open = registryText(
    await run('reg.exe', ['query', `HKCR\\${id}\\shell\\open\\command`, '/ve']),
  )
  const program = open ? windowsProgram(open, env) : null
  if (!program) return null
  return (await isExecutable(program)) ? program : null
}

function windowsProgram(open: string, env: Env): string | null {
  const trimmed = open.trim()
  const raw = trimmed.startsWith('"')
    ? /^"([^"]+\.exe)"/i.exec(trimmed)?.[1]
    : /^([^"]+?\.exe)(?=\s|$)/i.exec(trimmed)?.[1]
  if (!raw) return null
  const program = expandWindowsEnv(raw, env)
  if (!program || !WINDOWS_PROGRAMS.has(path.win32.basename(program).toLowerCase())) return null
  return program
}

function expandWindowsEnv(value: string, env: Env): string | null {
  let missing = false
  const expanded = value.replace(/%([^%]+)%/g, (_match, name: string) => {
    const found = getEnv(env, name, 'win32')
    if (!found) {
      missing = true
      return ''
    }
    return found
  })
  return missing ? null : expanded
}

const registryText = (printed: string): string | null =>
  /\sREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(printed)?.[1] ?? null

async function onLinux(env: Env, run: Run, isExecutable: IsExecutable): Promise<string | null> {
  const raw = (await run('xdg-settings', ['get', 'default-web-browser'])).trim().toLowerCase()
  const name = raw.endsWith('.desktop') ? raw.slice(0, -'.desktop'.length) : raw
  const commands = LINUX_COMMANDS.get(name) ?? []
  for (const command of commands) {
    const program = await findCommand(command, { env, platform: 'linux', isExecutable })
    if (program) return program
  }
  return null
}

const runWith =
  (env: Env): Run =>
  (command, args) =>
    new Promise((resolve, reject) => {
      const options = { env: env as NodeJS.ProcessEnv, timeout: TIMEOUT_MS, windowsHide: true }
      execFile(command, args, options, (error, stdout) => (error ? reject(error) : resolve(stdout)))
    })
