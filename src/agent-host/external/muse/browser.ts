// The browser the sign-in to Muse opens. mused takes the first one of its own list it finds, Chrome
// before all others, so it is told the user's default browser when that is one it can drive.

import { execFile } from 'node:child_process'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { findCommand, isExecutableFile, type Env } from '../../find-command'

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

/** By the start of the desktop entry's name; the commands are tried in turn. */
const LINUX_COMMANDS: ReadonlyArray<readonly [entry: string, commands: readonly string[]]> = [
  ['google-chrome', ['google-chrome', 'google-chrome-stable']],
  ['microsoft-edge', ['microsoft-edge', 'microsoft-edge-stable']],
  ['brave-browser', ['brave-browser', 'brave-browser-stable']],
  ['vivaldi', ['vivaldi', 'vivaldi-stable']],
  ['chromium', ['chromium', 'chromium-browser']],
]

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
    if (platform === 'win32') return await onWindows(run, isExecutable)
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

async function onWindows(run: Run, isExecutable: IsExecutable): Promise<string | null> {
  const choice =
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice'
  const id = registryText(await run('reg.exe', ['query', choice, '/v', 'ProgId']))
  if (!id || !/^[\w.-]+$/.test(id)) return null
  const open = registryText(
    await run('reg.exe', ['query', `HKCR\\${id}\\shell\\open\\command`, '/ve']),
  )
  const program = /^"([^"]+\.exe)"/i.exec(open ?? '')?.[1]
  if (!program || !WINDOWS_PROGRAMS.has(path.win32.basename(program).toLowerCase())) return null
  return (await isExecutable(program)) ? program : null
}

const registryText = (printed: string): string | null =>
  /\sREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(printed)?.[1] ?? null

async function onLinux(env: Env, run: Run, isExecutable: IsExecutable): Promise<string | null> {
  const entry = (await run('xdg-settings', ['get', 'default-web-browser'])).trim().toLowerCase()
  const commands = LINUX_COMMANDS.find(([start]) => entry.startsWith(start))?.[1] ?? []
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
