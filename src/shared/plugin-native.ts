// The program of its own a plugin may bring, as its manifest declares it: one file for each system
// and architecture, an asset of a release of the repository it is built from. Kettu downloads the
// one its computer needs, and the program talks to the plugin's script alone.

import { platformName } from './platform'
import type { InstalledKettuPlugin } from './plugins'

/** The permission a manifest with programs asks for; neither is taken without the other. */
export const NATIVE_PERMISSION = 'native'
/** What loads the script of a plugin whose program starts with it. */
export const NATIVE_START_TRIGGER = 'native.start'

/** What the program says and when it ends, told to the plugin's script. */
export const PLUGIN_NATIVE_EVENTS = {
  'native.message': NATIVE_PERMISSION,
  'native.exited': NATIVE_PERMISSION,
} as const

export const PROGRAM_PLATFORMS = ['darwin', 'win32', 'linux'] as const
export type ProgramPlatform = (typeof PROGRAM_PLATFORMS)[number]
export const PROGRAM_ARCHS = ['arm64', 'x64', 'universal'] as const
export type ProgramArch = (typeof PROGRAM_ARCHS)[number]

/** The largest file one program is downloaded as. */
export const PROGRAM_BYTES = 200 * 1024 * 1024
export const PROGRAM_RUN_CHARS = 300

interface ProgramFor {
  platform: ProgramPlatform
  /** `universal` holds both, on macOS alone. */
  arch: ProgramArch
  /** What of the archive is started: a program, or on macOS an app. Null when the file is it. */
  run: string | null
}

/** A file of a release, checked against its hash and size. */
export interface ReleasedProgram extends ProgramFor {
  url: string
  sha256: string
  size: number
}

/** A file in the folder a plugin is being written in, which never publishes. */
export interface FolderProgram extends ProgramFor {
  path: string
}

export type PluginProgram = ReleasedProgram | FolderProgram

export interface PluginNative {
  /** The public repository on GitHub the programs are built from. */
  source: string
  /** With the plugin, or when its script asks. */
  start: 'auto' | 'demand'
  /** Whether it is of use on a computer without a screen. */
  headless: boolean
  programs: PluginProgram[]
}

export function isFolderProgram(program: PluginProgram): program is FolderProgram {
  return 'path' in program
}

/** The build on GitHub a program came from, as the attestation of its file says. */
export interface ProgramBuild {
  commit: string
  /** The address of the public build. */
  run: string
  /** The workflow that ran: its file in the repository, and the branch or tag it was read from. */
  workflow: { path: string; ref: string }
  /** The workflow that signed, when it is another one than ran. */
  signer?: string
  /** What started the build, such as `push`. */
  trigger: string
  /** False for a machine of the author's own, who can change what it builds. */
  hosted: boolean
}

export interface BuiltProgram extends ReleasedProgram {
  build: ProgramBuild
}

/** The programs of a published version, as its listing gives them. */
export interface ListedNative extends Omit<PluginNative, 'programs'> {
  programs: BuiltProgram[]
}

/** The computer a program is to run on. */
export interface ProgramComputer {
  platform: string
  arch: string
  /** Whether the desktop app runs the host, and not the daemon. */
  desktop: boolean
}

/** The program for a computer: the one of its architecture, else the one for all of macOS. */
export function programFor(
  native: Pick<PluginNative, 'programs'>,
  { platform, arch }: Pick<ProgramComputer, 'platform' | 'arch'>,
): PluginProgram | null {
  const own = native.programs.filter((program) => program.platform === platform)
  return (
    own.find((program) => program.arch === arch) ??
    own.find((program) => program.arch === 'universal') ??
    null
  )
}

/** Why a plugin's program does not run on a computer; null when it does. */
export function programBar(
  native: Pick<PluginNative, 'programs' | 'headless'>,
  computer: ProgramComputer,
): 'system' | 'screen' | null {
  if (programFor(native, computer) === null) return 'system'
  return computer.desktop || native.headless ? null : 'screen'
}

/**
 * The computers programs are for, in words: "macOS, Windows, Linux arm64". A system with a program
 * for each of its architectures is named alone.
 */
export function programSystems(programs: readonly { platform: string; arch: string }[]): string[] {
  return PROGRAM_PLATFORMS.flatMap((platform) => {
    const archs = programs.filter((program) => program.platform === platform)
    if (archs.length === 0) return []
    const one = archs.length === 1 && archs[0]!.arch !== 'universal' ? ` ${archs[0]!.arch}` : ''
    return [`${platformName(platform)}${one}`]
  })
}

/** The same for the names a listing's `native` group gives them, such as `darwin arm64`. */
export function listedSystems(items: readonly string[]): string[] {
  return programSystems(
    items.map((item) => {
      const [platform = '', arch = ''] = item.split(' ')
      return { platform, arch }
    }),
  )
}

/** What a program is called where it is shown: the file or app that is started. */
export function programName(program: PluginProgram): string {
  const at = program.run ?? (isFolderProgram(program) ? program.path : program.url)
  const name = at.split('/').at(-1) ?? at
  if (program.run !== null || isFolderProgram(program)) return name
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

/** What macOS does the first time a downloaded app is opened, by the app's signature. */
export type ProgramFirstStart =
  /** Apple checked it, so the user is asked once. */
  | 'asks'
  /** Apple did not, so the user has to allow it in System Settings. */
  | 'refuses'

export type ProgramState =
  | 'stopped'
  | 'starting'
  | 'running'
  /** It ended by itself too often, and stays down until the user starts it. */
  | 'down'
  /** It could not be started; `problem` says why. */
  | 'failed'

/** What of a package's programs is for the computer it is on, or is to be put on. */
export interface ProgramHere {
  /** Why it never runs there; null when it can. */
  bar: 'system' | 'screen' | null
  /** The program for it; null when the package has none. */
  own: PluginProgram | null
}

/** The program of a package that is not installed yet. */
export interface PlannedProgram extends ProgramHere {
  /** The build it came from; null from anywhere but the Marketplace, where nobody checked it. */
  build: ProgramBuild | null
}

/** The program of an installed plugin on the host it is installed on. */
export interface InstalledProgramStatus extends ProgramHere {
  state: ProgramState
  /** Why it did not start or stays down, in the user's words. */
  problem: string | null
  /** What macOS does the first time it is opened; null elsewhere and once it has run. */
  firstStart: ProgramFirstStart | null
}

/** The host's method for the user's own start of a program that stays down. */
export interface PluginProgramContract {
  // Starts the program of a plugin that is on, after it ended too often or did not start. Whether
  // it runs then is in the plugin's `program`: one that fails is no error of the request.
  'plugins.startProgram': { params: { pluginId: string }; result: InstalledKettuPlugin }
}
