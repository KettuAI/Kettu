// The places a plugin's file calls keep out of, as lists: what holds keys and sign-ins, which is
// closed altogether, and what tells the system, a shell or Git which programs to run, which is
// closed to changes.

import path from 'node:path'
import { BLOCKED_SECRET_CHAINS, BLOCKED_SECRET_SEGMENTS } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { KETTU_HOME_FOLDER } from '@shared/storage'
import { getEnv, type Env } from '../find-command'
import { isAbsolutePath } from '../paths'

/** The app's data folder, a development build's, and the one of Kettu without its app. */
const APP_FOLDERS = ['Kettu', 'Kettu Dev', 'Kettu Daemon', 'kettu'] as const

/** The files agents and developers' tools keep a sign-in in, below the home folder. */
const HOME_SIGN_INS: readonly string[] = [
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.config/git/credentials',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.my.cnf',
  '.vault-token',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.gem/credentials',
  '.terraform.d/credentials.tfrc.json',
  '.config/hub',
  '.config/glab-cli/config.yml',
  '.claude.json',
  '.augment/session.json',
  '.codebuddy/local_storage',
  // Some agents read their keys from here.
  '.env',
]

type Lists = Readonly<Partial<Record<Platform, readonly string[]>>>

/** Where every folder of a Mac has a second name that the system never resolves. */
export const SECOND_NAMES: readonly string[] = ['/System/Volumes', '/.vol']

const SYSTEM_FOLDERS: Lists = {
  darwin: [
    '/Library/Keychains',
    '/System/Library/Keychains',
    '/private/var/db',
    '/private/etc/master.passwd',
    '/dev',
    ...SECOND_NAMES,
  ],
  // `/proc` also gives the environment, memory and open files of every program of the user's.
  linux: [
    '/proc',
    '/sys',
    '/dev',
    '/run/user',
    '/run/secrets',
    '/run/credentials',
    '/etc/shadow',
    '/etc/gshadow',
  ],
}

const KEYRINGS: Lists = {
  linux: ['.local/share/kwalletd', '.kde/share/apps/kwallet'],
}

/** Browsers' profiles, with the cookies that sign the user in, in the folders apps keep data in. */
const BROWSER_DATA: Lists = {
  darwin: [
    'Google/Chrome',
    'Google/Chrome Beta',
    'Google/Chrome Dev',
    'Google/Chrome Canary',
    'Google/Chrome for Testing',
    'Chromium',
    'Microsoft Edge',
    'Microsoft Edge Beta',
    'Microsoft Edge Dev',
    'Microsoft Edge Canary',
    'BraveSoftware',
    'Arc',
    'Vivaldi',
    'Vivaldi Snapshot',
    'com.operasoftware.Opera',
    'com.operasoftware.OperaNext',
    'com.operasoftware.OperaDeveloper',
    'com.operasoftware.OperaGX',
    'Firefox',
  ],
  linux: [
    'google-chrome',
    'google-chrome-beta',
    'google-chrome-unstable',
    'google-chrome-for-testing',
    'chromium',
    'microsoft-edge',
    'microsoft-edge-beta',
    'microsoft-edge-dev',
    'BraveSoftware',
    'vivaldi',
    'vivaldi-snapshot',
    'opera',
    'opera-beta',
    'opera-developer',
    'mozilla',
  ],
  win32: [
    'Google/Chrome',
    'Google/Chrome Beta',
    'Google/Chrome Dev',
    'Google/Chrome SxS',
    'Google/Chrome for Testing',
    'Chromium',
    'Microsoft/Edge',
    'Microsoft/Edge Beta',
    'Microsoft/Edge Dev',
    'Microsoft/Edge SxS',
    'BraveSoftware',
    'Vivaldi',
    'Opera Software',
    'Mozilla',
    'Packages/TheBrowserCompany.Arc_ttt1ap7aakyb4',
    'Packages/Mozilla.Firefox_n80bbvh6b1yt2',
  ],
}

/** The same below the home folder, for the ones that are elsewhere. */
const BROWSER_HOME: Lists = {
  darwin: ['Library/Safari'],
  linux: [
    '.mozilla',
    'snap/chromium',
    'snap/firefox',
    'snap/brave',
    'snap/opera',
    'snap/vivaldi',
    'snap/microsoft-edge',
    '.var/app/com.google.Chrome',
    '.var/app/com.google.ChromeDev',
    '.var/app/org.chromium.Chromium',
    '.var/app/com.microsoft.Edge',
    '.var/app/com.brave.Browser',
    '.var/app/com.vivaldi.Vivaldi',
    '.var/app/com.opera.Opera',
    '.var/app/org.mozilla.firefox',
  ],
}

/** Closed by name and never looked at: macOS asks the user when an app touches another's container. */
const UNTOUCHED: Lists = {
  darwin: ['Library/Containers/com.apple.Safari'],
}

/** Zsh runs the compiled copy of one of these in its place. */
const ZSH_FILES: readonly string[] = [
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.zlogout',
].flatMap((name) => [name, `${name}.zwc`])

/** What a shell, a desktop session or Git runs or takes programs from, in the home folder. */
const HOME_STARTS: readonly string[] = [
  ...ZSH_FILES,
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.bash_aliases',
  '.profile',
  '.kshrc',
  '.cshrc',
  '.tcshrc',
  '.login',
  '.xprofile',
  '.xsession',
  '.xsessionrc',
  '.xinitrc',
  '.gitconfig',
]
/** The same in the user's configuration folder. */
const CONFIG_STARTS: readonly string[] = [
  ...ZSH_FILES.map((name) => `zsh/${name}`),
  'fish',
  'powershell',
  'autostart',
  'autostart-scripts',
  'plasma-workspace',
  'systemd',
  'environment.d',
  'git',
]
/** The same in the user's data folder. */
const DATA_STARTS: readonly string[] = ['systemd', 'dbus-1']

const WINDOWS_STARTUP = 'Microsoft/Windows/Start Menu/Programs/Startup'
const POWERSHELL_FOLDERS: readonly string[] = ['PowerShell', 'WindowsPowerShell']

const SYSTEM_STARTS: Lists = {
  darwin: ['/Library/LaunchAgents', '/Library/LaunchDaemons', '/Library/StartupItems'],
}

export interface PlacesOf {
  platform: Platform
  /** The user's home folder. */
  home: string
  /** The user's environment, which can move the folders. */
  env: Env
}

/** The absolute paths in the variables `names`, of those that are set. */
function variables({ env, platform }: PlacesOf, ...names: string[]): string[] {
  return names.flatMap((name) => {
    const value = getEnv(env, name, platform)?.trim()
    return value && isAbsolutePath(value, platform) ? [value] : []
  })
}

function joiner(platform: Platform): (base: string, relative: string) => string {
  const p = platform === 'win32' ? path.win32 : path.posix
  return (base, relative) => p.join(base, ...relative.split('/'))
}

/** What is closed to every call, besides the agents' folders and Kettu's data folder itself. */
export function closedPlaces(of: PlacesOf): string[] {
  const { platform, home } = of
  const below = joiner(platform)
  const appData =
    platform === 'darwin'
      ? [below(home, 'Library/Application Support')]
      : platform === 'win32'
        ? [
            below(home, 'AppData/Roaming'),
            below(home, 'AppData/Local'),
            ...variables(of, 'APPDATA', 'LOCALAPPDATA'),
          ]
        : [below(home, '.config'), ...variables(of, 'XDG_CONFIG_HOME')]
  const shared = [below(home, '.local/share'), ...variables(of, 'XDG_DATA_HOME')]
  const configs = [below(home, '.config'), ...variables(of, 'XDG_CONFIG_HOME')]
  const chains = BLOCKED_SECRET_CHAINS.map((chain) => chain.join('/'))
  // The lists are lower case, as they are compared; on Linux, where case counts, these are the
  // names the tools use.
  return [
    ...appData.flatMap((base) => APP_FOLDERS.map((name) => below(base, name))),
    ...shared.map((base) => below(base, 'kettu')),
    below(home, KETTU_HOME_FOLDER),
    ...[...BLOCKED_SECRET_SEGMENTS].filter((n) => n !== '.git').map((name) => below(home, name)),
    ...chains.map((chain) => below(home, chain)),
    // A moved configuration or data folder takes the tools' sign-ins along.
    ...configs.flatMap((base) =>
      chains
        .filter((chain) => chain.startsWith('.config/'))
        .map((chain) => below(base, chain.slice('.config/'.length))),
    ),
    ...shared.map((base) => below(base, 'keyrings')),
    ...appData.flatMap((base) =>
      platform === 'win32'
        ? ['Protect', 'Credentials', 'Crypto', 'Vault'].map((name) =>
            below(base, `Microsoft/${name}`),
          )
        : [],
    ),
    ...appData.flatMap((base) => (BROWSER_DATA[platform] ?? []).map((name) => below(base, name))),
    ...(BROWSER_HOME[platform] ?? []).map((folder) => below(home, folder)),
    ...HOME_SIGN_INS.map((file) => below(home, file)),
    ...(KEYRINGS[platform] ?? []).map((folder) => below(home, folder)),
    ...variables(of, 'GNUPGHOME', 'KUBECONFIG', 'NPM_CONFIG_USERCONFIG', 'NETRC'),
    ...(SYSTEM_FOLDERS[platform] ?? []),
  ]
}

/** What is closed to every call without ever being looked at. */
export function untouchedPlaces({ platform, home }: PlacesOf): string[] {
  return (UNTOUCHED[platform] ?? []).map((folder) => joiner(platform)(home, folder))
}

/**
 * What no call may change: `usual` where it always is, below the home folder or the system's, and
 * `moved` where a variable puts it.
 */
export function startPlaces(of: PlacesOf): { usual: string[]; moved: string[] } {
  const { platform, home } = of
  const below = joiner(platform)
  const all = (bases: readonly string[], names: readonly string[]): string[] =>
    bases.flatMap((base) => names.map((name) => below(base, name)))
  const usual = [
    ...all([home], HOME_STARTS),
    ...all([below(home, '.config')], CONFIG_STARTS),
    ...all([below(home, '.local/share')], DATA_STARTS),
    ...(SYSTEM_STARTS[platform] ?? []),
  ]
  const moved = [
    ...all(variables(of, 'ZDOTDIR'), ZSH_FILES),
    ...all(variables(of, 'XDG_CONFIG_HOME'), CONFIG_STARTS),
    ...all(variables(of, 'XDG_DATA_HOME'), DATA_STARTS),
    ...variables(of, 'GIT_CONFIG_GLOBAL'),
  ]
  if (platform === 'darwin') usual.push(below(home, 'Library/LaunchAgents'))
  if (platform === 'win32') {
    const everybody = variables(of, 'PROGRAMDATA', 'ALLUSERSPROFILE')
    usual.push(
      ...all([below(home, 'AppData/Roaming'), 'C:\\ProgramData'], [WINDOWS_STARTUP]),
      ...all([below(home, 'Documents')], POWERSHELL_FOLDERS),
    )
    moved.push(
      ...all([...variables(of, 'APPDATA'), ...everybody], [WINDOWS_STARTUP]),
      ...all(
        variables(of, 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial').map((folder) =>
          below(folder, 'Documents'),
        ),
        POWERSHELL_FOLDERS,
      ),
    )
  }
  return { usual, moved }
}
