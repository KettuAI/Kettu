// 本机可供会话或文件在外部打开的应用（代码编辑器、IDE 与主流外部终端）：
// 先列出自动检测到的已知应用，再列出用户手动选择的应用。
// 主进程全权掌握真实可执行路径，渲染进程仅通过 ID 引用。

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { app, dialog, nativeImage, shell, type BrowserWindow } from 'electron'
import type { EditorApp, EditorKind, EditorList } from '@shared/editors'
import type { Platform } from '@shared/platform'
import { normalizeWindowsUrlPathname } from '@shared/windows-path'
import { findCommand, isExecutableFile, type Env } from '../agent-host/find-command'
import { relaunchEnv } from './appimage'
import { t } from './i18n'
import { JsonFileWriter, readJsonFile, type JsonFileFlushOptions } from './json-file'
import { createLogger } from './log'
import { holdUnread } from './unread-files'
import { openLocalFile } from './open-file'

const log = createLogger('editors')

export interface KnownEditor {
  id: string
  name: string
  /** 应用类别：编辑器或外部终端（默认视作编辑器）。 */
  kind?: EditorKind
  /** 应用注册的 URL Scheme，可在 macOS / Windows 上不受安装路径限制地定位。 */
  scheme?: string
  /** macOS `.app` 包名列表（不含 `.app` 后缀），默认在 /Applications 与 ~/Applications 查找。 */
  bundles: string[]
  /** macOS 额外查找目录（例如系统内置工具 /System/Applications/Utilities）。 */
  macFolders?: readonly string[]
  /** Linux PATH 上对应的可执行命令名。 */
  command?: string
  /** Windows PATH 或常见安装目录中查找的可执行文件名列表。 */
  winCommands?: readonly string[]
  /** macOS 通过 `open -a <app> --args ...` 启动时需要附加的参数（为空时直接传目录目标）。 */
  macArgs?: (target: string) => string[]
  /** Windows 启动参数构造器（缺省为 `[target]`）。 */
  winArgs?: (target: string) => string[]
  /** Linux 启动参数构造器（缺省为 `[target]`）。 */
  linuxArgs?: (target: string) => string[]
}

/** 已知代码编辑器与 IDE，按展示顺序排列。 */
export const KNOWN_EDITORS: readonly KnownEditor[] = [
  {
    id: 'vscode',
    name: 'Visual Studio Code',
    kind: 'editor',
    scheme: 'vscode',
    bundles: ['Visual Studio Code'],
    command: 'code',
  },
  {
    id: 'vscode-insiders',
    name: 'VS Code Insiders',
    kind: 'editor',
    scheme: 'vscode-insiders',
    bundles: ['Visual Studio Code - Insiders'],
    command: 'code-insiders',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    kind: 'editor',
    scheme: 'cursor',
    bundles: ['Cursor'],
    command: 'cursor',
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    kind: 'editor',
    scheme: 'windsurf',
    bundles: ['Windsurf'],
    command: 'windsurf',
  },
  { id: 'zed', name: 'Zed', kind: 'editor', scheme: 'zed', bundles: ['Zed'], command: 'zed' },
  {
    id: 'sublime-text',
    name: 'Sublime Text',
    kind: 'editor',
    scheme: 'subl',
    bundles: ['Sublime Text'],
    command: 'subl',
  },
  { id: 'xcode', name: 'Xcode', kind: 'editor', bundles: ['Xcode'] },
  { id: 'nova', name: 'Nova', kind: 'editor', bundles: ['Nova'] },
  { id: 'bbedit', name: 'BBEdit', kind: 'editor', bundles: ['BBEdit'] },
  { id: 'textmate', name: 'TextMate', kind: 'editor', bundles: ['TextMate'] },
  {
    id: 'intellij-idea',
    name: 'IntelliJ IDEA',
    kind: 'editor',
    // JetBrains Toolbox 会按版本命名 .app 包。
    bundles: [
      'IntelliJ IDEA',
      'IntelliJ IDEA Ultimate',
      'IntelliJ IDEA CE',
      'IntelliJ IDEA Community Edition',
    ],
    command: 'idea',
  },
  {
    id: 'webstorm',
    name: 'WebStorm',
    kind: 'editor',
    bundles: ['WebStorm'],
    command: 'webstorm',
  },
  {
    id: 'pycharm',
    name: 'PyCharm',
    kind: 'editor',
    bundles: ['PyCharm', 'PyCharm Professional Edition', 'PyCharm CE', 'PyCharm Community Edition'],
    command: 'pycharm',
  },
  { id: 'goland', name: 'GoLand', kind: 'editor', bundles: ['GoLand'], command: 'goland' },
  {
    id: 'rustrover',
    name: 'RustRover',
    kind: 'editor',
    bundles: ['RustRover'],
    command: 'rustrover',
  },
  {
    id: 'android-studio',
    name: 'Android Studio',
    kind: 'editor',
    bundles: ['Android Studio'],
  },
  { id: 'fleet', name: 'Fleet', kind: 'editor', bundles: ['Fleet'] },
]

/** 已知外部终端应用（按主流程度排序），打开时一律传参数数组避免任何 Shell 拼接注入。 */
export const KNOWN_TERMINALS: readonly KnownEditor[] = [
  {
    id: 'ghostty',
    name: 'Ghostty',
    kind: 'terminal',
    bundles: ['Ghostty'],
    command: 'ghostty',
    winCommands: ['ghostty.exe'],
    linuxArgs: (target) => [`--working-directory=${target}`],
    winArgs: (target) => [`--working-directory=${target}`],
  },
  {
    id: 'iterm2',
    name: 'iTerm2',
    kind: 'terminal',
    bundles: ['iTerm'],
  },
  {
    id: 'warp',
    name: 'Warp',
    kind: 'terminal',
    scheme: 'warp',
    bundles: ['Warp'],
    command: 'warp-terminal',
    winCommands: ['warp.exe'],
    linuxArgs: (target) => [target],
    winArgs: (target) => [target],
  },
  {
    id: 'terminal',
    name: 'Terminal',
    kind: 'terminal',
    bundles: ['Terminal'],
    macFolders: ['/System/Applications/Utilities', '/Applications/Utilities'],
  },
  {
    id: 'windows-terminal',
    name: 'Windows Terminal',
    kind: 'terminal',
    bundles: [],
    winCommands: ['wt.exe'],
    winArgs: (target) => ['-d', target],
  },
  {
    id: 'wezterm',
    name: 'WezTerm',
    kind: 'terminal',
    bundles: ['WezTerm'],
    command: 'wezterm',
    winCommands: ['wezterm-gui.exe'],
    linuxArgs: (target) => ['start', '--cwd', target],
    winArgs: (target) => ['start', '--cwd', target],
  },
  {
    id: 'alacritty',
    name: 'Alacritty',
    kind: 'terminal',
    bundles: ['Alacritty'],
    command: 'alacritty',
    winCommands: ['alacritty.exe'],
    macArgs: (target) => ['--working-directory', target],
    linuxArgs: (target) => ['--working-directory', target],
    winArgs: (target) => ['--working-directory', target],
  },
  {
    id: 'kitty',
    name: 'kitty',
    kind: 'terminal',
    bundles: ['kitty'],
    command: 'kitty',
    macArgs: (target) => ['--directory', target],
    linuxArgs: (target) => ['--directory', target],
  },
  {
    id: 'powershell',
    name: 'PowerShell',
    kind: 'terminal',
    bundles: [],
    winCommands: ['pwsh.exe'],
    winArgs: (target) => ['-NoExit', '-WorkingDirectory', target],
  },
  {
    id: 'gnome-terminal',
    name: 'GNOME Terminal',
    kind: 'terminal',
    bundles: [],
    command: 'gnome-terminal',
    linuxArgs: (target) => ['--working-directory', target],
  },
  {
    id: 'konsole',
    name: 'Konsole',
    kind: 'terminal',
    bundles: [],
    command: 'konsole',
    linuxArgs: (target) => ['--workdir', target],
  },
  {
    id: 'foot',
    name: 'Foot',
    kind: 'terminal',
    bundles: [],
    command: 'foot',
    linuxArgs: (target) => ['--working-directory', target],
  },
]

const KNOWN_APPS: readonly KnownEditor[] = [...KNOWN_EDITORS, ...KNOWN_TERMINALS]
const KNOWN_BY_ID = new Map<string, KnownEditor>(KNOWN_APPS.map((entry) => [entry.id, entry]))

const PATH_MAX_CHARS = 4_096
const ID_MAX_CHARS = 256
const NAME_MAX_CHARS = 256
const MAX_CUSTOM = 10
const DETECTION_TTL_MS = 60_000
const OPEN_TIMEOUT_MS = 15_000
const EARLY_EXIT_CHECK_MS = 250
const CUSTOM_PREFIX = 'custom:'

/** 已检测或用户选择的应用记录，真实路径仅留在主进程内。 */
interface Editor {
  id: string
  name: string
  kind: EditorKind
  /** macOS 上为 `.app` 路径，Windows 上为 `.exe` 路径，Linux 上为命令路径。 */
  program: string
}

/** 构造完毕、可直接安全传给 execFile/spawn 的启动参数描述。 */
export interface EditorLaunchSpec {
  executable: string
  args: string[]
  cwd?: string
  kind: EditorKind
}

/** `editors.json` 持久化结构。 */
interface EditorsState {
  last: string | null
  /** 用户手动选择的应用，按最近使用倒序排列。 */
  custom: { id: string; name: string; path: string }[]
}

export type PathKind = 'file' | 'directory' | null

export interface EditorsOptions {
  /** `<userData>/editors.json`。 */
  file: string
  platform?: Platform
  home?: string
  env?: Env
  /** 检测路径是文件、目录还是不存在。 */
  kind?(file: string): Promise<PathKind>
  /** 判断文件是否为可执行程序。 */
  isExecutable?(file: string): Promise<boolean>
  /** 查询注册了指定 URL Scheme 的本地应用路径（测试可注入）。 */
  appForScheme?(scheme: string): Promise<string | null>
  /** 读取应用图标的 PNG data URL（测试可注入以避免依赖 Electron nativeImage）。 */
  readIcon?(program: string): Promise<string | null>
  /** 使用安全参数启动目标应用。 */
  launch?(program: string, target: string, spec: EditorLaunchSpec): Promise<void>
  /** Opens a regular non-executable local file in the OS default app (injectable for tests). */
  openDefaultFile?(file: string): Promise<void>
  now?(): number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

export async function pathKind(file: string): Promise<PathKind> {
  try {
    const info = await stat(file)
    if (info.isDirectory()) return 'directory'
    return info.isFile() ? 'file' : null
  } catch {
    return null
  }
}

/** 根据应用路径生成稳定自定义 ID；Windows 路径忽略大小写。 */
export function customId(program: string, platform: Platform): string {
  const key = platform === 'win32' ? program.toLowerCase() : program
  return `${CUSTOM_PREFIX}${createHash('sha256').update(key).digest('hex').slice(0, 12)}`
}

function appName(program: string, platform: Platform): string {
  const base = pathApi(platform).basename(program)
  const extension = platform === 'darwin' ? '.app' : platform === 'win32' ? '.exe' : ''
  const named = extension !== '' && base.toLowerCase().endsWith(extension)
  return named && base.length > extension.length ? base.slice(0, -extension.length) : base
}

/** 解析 `editors.json`，自动过滤异常或非主进程写入的脏项。 */
function parseState(raw: unknown, platform: Platform): EditorsState {
  const state: EditorsState = { last: null, custom: [] }
  if (typeof raw !== 'object' || raw === null) return state
  const { last, custom } = raw as Record<string, unknown>
  if (typeof last === 'string' && last.length > 0 && last.length <= ID_MAX_CHARS) state.last = last
  if (!Array.isArray(custom)) return state
  for (const item of custom) {
    if (state.custom.length === MAX_CUSTOM) break
    if (typeof item !== 'object' || item === null) continue
    const { name, path: program } = item as Record<string, unknown>
    if (
      typeof program !== 'string' ||
      program.length > PATH_MAX_CHARS ||
      program.includes('\0') ||
      !pathApi(platform).isAbsolute(program)
    ) {
      continue
    }
    const id = customId(program, platform)
    if (state.custom.some((known) => known.id === id)) continue
    const shown =
      typeof name === 'string' && name.length > 0 && name.length <= NAME_MAX_CHARS
        ? name
        : appName(program, platform)
    state.custom.push({ id, name: shown, path: program })
  }
  return state
}

async function defaultAppForScheme(scheme: string): Promise<string | null> {
  try {
    const info = await app.getApplicationInfoForProtocol(`${scheme}://`)
    return info.path || null
  } catch {
    return null // 当前系统没有应用注册该 Scheme
  }
}

/**
 * 补齐 Linux 桌面启动器精简 PATH 中常缺失的用户/包管理器可执行目录。
 */
function linuxSearchPath(inherited: string | undefined, home: string): string {
  const extra = [
    path.posix.join(home, '.local/bin'),
    path.posix.join(home, '.local/share/JetBrains/Toolbox/scripts'),
    '/usr/local/bin',
    '/snap/bin',
  ]
  const folders = inherited ? inherited.split(':') : []
  return [...folders, ...extra.filter((folder) => !folders.includes(folder))].join(':')
}

/**
 * 补齐 Windows 常见外部终端安装路径（WindowsApps、Warp、WezTerm、Alacritty、PowerShell 7）。
 */
function windowsSearchPath(inherited: string | undefined, home: string, env: Env): string {
  const localAppData = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
  const programFiles = env.ProgramFiles || 'C:\\Program Files'
  const extra = [
    path.win32.join(localAppData, 'Microsoft', 'WindowsApps'),
    path.win32.join(localAppData, 'Programs', 'Warp'),
    path.win32.join(programFiles, 'WezTerm'),
    path.win32.join(programFiles, 'Alacritty'),
    path.win32.join(programFiles, 'Ghostty'),
    path.win32.join(programFiles, 'PowerShell', '7'),
  ]
  const folders = inherited ? inherited.split(';').filter(Boolean) : []
  const seen = new Set(folders.map((entry) => entry.toLowerCase()))
  for (const folder of extra) {
    if (!seen.has(folder.toLowerCase())) {
      folders.push(folder)
      seen.add(folder.toLowerCase())
    }
  }
  return folders.join(';')
}

/**
 * Sanitizes the child environment before spawning an external editor or terminal so Electron
 * flags and Linux AppImage mount libraries never break the launched application.
 */
export function editorLaunchEnv(env: Env, platform: Platform = process.platform): Env {
  const base: Env = Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const name = key.toUpperCase()
      return !name.startsWith('ELECTRON_') && name !== 'CHROME_DESKTOP'
    }),
  )
  if (platform !== 'linux') return base
  const appDir = base['APPDIR']
  const sanitized = relaunchEnv(base, appDir && appDir.startsWith('/') ? appDir : '/nonexistent')
  delete sanitized['APPIMAGE']
  return sanitized
}

/**
 * 根据应用定义与目标平台构造安全的参数数组启动规格（绝不使用 Shell 字符串拼接）。
 */
export function buildLaunchSpec(
  editor: Pick<Editor, 'id' | 'kind' | 'program'>,
  target: string,
  platform: Platform,
): EditorLaunchSpec {
  const known = KNOWN_BY_ID.get(editor.id)
  if (platform === 'darwin') {
    const extraArgs = known?.macArgs?.(target)
    return {
      executable: '/usr/bin/open',
      args:
        extraArgs && extraArgs.length > 0
          ? ['-a', editor.program, '--args', ...extraArgs]
          : ['-a', editor.program, target],
      kind: editor.kind,
    }
  }
  const args =
    platform === 'win32'
      ? (known?.winArgs?.(target) ?? [target])
      : (known?.linuxArgs?.(target) ?? [target])
  return {
    executable: editor.program,
    args,
    ...(editor.kind === 'terminal' ? { cwd: target } : {}),
    kind: editor.kind,
  }
}

/**
 * Spawns a detached editor process on Linux/Windows and watches briefly for immediate non-zero
 * exit failures so broken launchers surface errors and trigger fallbacks instead of failing silently.
 */
export function spawnDetachedEditor(
  spec: EditorLaunchSpec,
  env: Env,
  platform: Platform = process.platform,
  earlyExitMs = EARLY_EXIT_CHECK_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.executable, spec.args, {
      detached: true,
      stdio: 'ignore',
      // Do not set windowsHide so the first window of a Windows GUI app stays visible.
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      env: editorLaunchEnv(env, platform),
    })
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      child.off('error', onError)
      child.off('exit', onExit)
      child.off('spawn', onSpawn)
    }
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve()
    }
    const onError = (error: Error) => finish(error)
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0 && signal === null) {
        finish()
      } else {
        const detail = signal
          ? `terminated by signal ${signal}`
          : `exited with code ${code ?? 'unknown'}`
        finish(new Error(detail))
      }
    }
    const onSpawn = () => {
      timer = setTimeout(() => {
        child.unref()
        finish()
      }, earlyExitMs)
      timer.unref()
    }
    child.once('error', onError)
    child.once('exit', onExit)
    child.once('spawn', onSpawn)
  })
}

/**
 * Opens a validated local file from inside a Linux AppImage using `xdg-open` with a sanitized
 * environment so AppImage mount libraries never break desktop launchers, falling back to
 * `shell.openPath` when `xdg-open` is unavailable on PATH.
 */
export async function openPathFromLinuxAppImage(
  resolved: string,
  env: Env,
  fallbackOpenPath: (file: string) => Promise<string> = (file) => shell.openPath(file),
  earlyExitMs = EARLY_EXIT_CHECK_MS,
): Promise<string> {
  const sanitized = editorLaunchEnv(env, 'linux')
  const xdgOpen = await findCommand('xdg-open', {
    platform: 'linux',
    env: sanitized,
    isExecutable: (file) => isExecutableFile(file, 'linux'),
  })
  if (!xdgOpen) return fallbackOpenPath(resolved)
  try {
    await spawnDetachedEditor(
      { executable: xdgOpen, args: [resolved], kind: 'editor' },
      env,
      'linux',
      earlyExitMs,
    )
    return ''
  } catch (error) {
    return messageOf(error)
  }
}

function defaultLaunch(
  platform: Platform,
  env: Env,
): (program: string, target: string, spec: EditorLaunchSpec) => Promise<void> {
  if (platform === 'darwin') {
    return (_program, _target, spec) =>
      new Promise((resolve, reject) => {
        execFile(
          spec.executable,
          spec.args,
          { timeout: OPEN_TIMEOUT_MS },
          (error, _stdout, stderr) => {
            if (error) reject(new Error(String(stderr).trim() || error.message))
            else resolve()
          },
        )
      })
  }
  return (_program, _target, spec) => spawnDetachedEditor(spec, env, platform)
}

export class Editors {
  private readonly platform: Platform
  private readonly home: string
  private readonly env: Env
  private readonly kind: (file: string) => Promise<PathKind>
  private readonly isExecutable: (file: string) => Promise<boolean>
  private readonly appForScheme: (scheme: string) => Promise<string | null>
  private readonly readIcon: ((program: string) => Promise<string | null>) | undefined
  private readonly launch: (
    program: string,
    target: string,
    spec: EditorLaunchSpec,
  ) => Promise<void>
  private readonly openDefaultFile: (file: string) => Promise<void>
  private readonly now: () => number
  private readonly writer: JsonFileWriter
  private state: Promise<EditorsState> | null = null
  private detected: { at: number; editors: Promise<Editor[]> } | null = null
  /** 进程生命周期内按应用路径缓存的图标数据。 */
  private readonly icons = new Map<string, Promise<string | null>>()

  constructor(private readonly options: EditorsOptions) {
    this.platform = options.platform ?? process.platform
    this.home = options.home ?? os.homedir()
    this.env = options.env ?? process.env
    this.kind = options.kind ?? pathKind
    this.isExecutable = options.isExecutable ?? ((file) => isExecutableFile(file, this.platform))
    this.appForScheme = options.appForScheme ?? defaultAppForScheme
    this.readIcon = options.readIcon
    this.launch = options.launch ?? defaultLaunch(this.platform, this.env)
    this.openDefaultFile =
      options.openDefaultFile ??
      ((file) =>
        openLocalFile(file, {
          platform: this.platform,
          env: this.env,
          ...(this.platform === 'linux' && (this.env['APPIMAGE'] || this.env['APPDIR'])
            ? { openPath: (resolved) => openPathFromLinuxAppImage(resolved, this.env) }
            : {}),
        }))
    this.now = options.now ?? Date.now
    this.writer = new JsonFileWriter(options.file, log, 0)
  }

  async list(): Promise<EditorList> {
    const [editors, state] = await Promise.all([this.installed(), this.load()])
    return {
      editors: await Promise.all(editors.map((editor) => this.shown(editor))),
      last: editors.some((editor) => editor.id === state.last) ? state.last : null,
    }
  }

  /** 在指定已检测应用中打开文件或目录，并将其记为上次使用的应用。 */
  async open(editorId: unknown, target: unknown): Promise<void> {
    if (typeof editorId !== 'string' || editorId.length === 0 || editorId.length > ID_MAX_CHARS) {
      throw new Error(`An editor id must be a string of 1 to ${ID_MAX_CHARS} characters`)
    }
    const resolved = await this.target(target)
    const editor = (await this.installed()).find((item) => item.id === editorId)
    if (!editor) throw new Error(`Unknown editor "${editorId}"`)
    // 若通过外部终端打开单个文件，自动定位到其所在目录，避免终端无法接收文件路径。
    const launchTarget =
      editor.kind === 'terminal' && resolved.kind === 'file'
        ? pathApi(this.platform).dirname(resolved.path)
        : resolved.path
    await this.start(editor, launchTarget)
    await this.update((state) => ({ ...state, last: editor.id }))
  }

  /**
   * Opens a file or folder in the best available editor:
   * - On macOS, when opening a regular file with no remembered code editor in Kettu, tries the
   *   system's default app for that file type first (through `openLocalFile` so executables and
   *   scripts are never launched directly).
   * - Otherwise tries the remembered code editor first.
   * - When launching fails (for example an incompatible Xcode bundle after a macOS upgrade),
   *   falls back to the macOS default app for files, then to other installed code editors, and
   *   finally to the system app chooser.
   */
  async openDefault(window: BrowserWindow | null, target: unknown): Promise<void> {
    const resolved = await this.target(target)
    const [installed, state] = await Promise.all([this.installed(), this.load()])
    const codeEditors = installed.filter((editor) => editor.kind !== 'terminal')
    const preferred =
      state.last !== null ? (codeEditors.find((editor) => editor.id === state.last) ?? null) : null
    const canTrySystemDefault = resolved.kind === 'file'
    const preferSystemDefaultOnMac = this.platform === 'darwin' && canTrySystemDefault

    let triedSystemDefault = false
    const trySystemDefault = async (): Promise<boolean> => {
      if (!canTrySystemDefault || triedSystemDefault) return false
      triedSystemDefault = true
      try {
        await this.openDefaultFile(resolved.path)
        return true
      } catch (error) {
        log.warn(`Could not open ${resolved.path} in the system default app: ${messageOf(error)}`)
        return false
      }
    }

    // On macOS, respect the file type's system default app until the user picks an editor in Kettu.
    if (preferSystemDefaultOnMac && !preferred) {
      if (await trySystemDefault()) return
    }

    if (preferred) {
      try {
        await this.start(preferred, resolved.path)
        return
      } catch {
        // Drop a stale remembered editor that failed to start so future clicks do not repeat it.
        await this.update((current) =>
          current.last === preferred.id ? { ...current, last: null } : current,
        )
      }
      if (preferSystemDefaultOnMac && (await trySystemDefault())) return
    }

    const candidates = preferred
      ? codeEditors.filter((editor) => editor.id !== preferred.id)
      : codeEditors
    for (const editor of candidates) {
      try {
        await this.start(editor, resolved.path)
        return
      } catch {
        // `this.start` already logged the failure; try the next available editor.
      }
    }

    // On Linux and Windows, fall back to the OS default app after detected code editors fail or
    // none are installed (openLocalFile still blocks executables and scripts).
    if (await trySystemDefault()) return

    await this.chooseResolved(window, resolved)
  }

  /**
   * 弹出系统应用选择器并打开目标文件或目录；若选择了未知应用则记住以便后续直接列出。
   * 用户取消选择时返回 null。
   */
  async choose(window: BrowserWindow | null, target: unknown): Promise<EditorApp | null> {
    const resolved = await this.target(target)
    return this.chooseResolved(window, resolved)
  }

  private async chooseResolved(
    window: BrowserWindow | null,
    resolved: { path: string; kind: 'file' | 'directory' },
  ): Promise<EditorApp | null> {
    const programs = t('dialogs.programs')
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseEditor'),
      properties: ['openFile', 'dontAddToRecent'],
      ...(this.platform === 'darwin'
        ? { defaultPath: '/Applications', filters: [{ name: programs, extensions: ['app'] }] }
        : this.platform === 'win32'
          ? { filters: [{ name: programs, extensions: ['exe'] }] }
          : {}),
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    const [picked] = result.filePaths
    if (result.canceled || !picked) return null
    if (!(await this.isApp(picked))) throw new Error(t('editors.notApp', { path: picked }))

    const key = await this.canonical(picked)
    let editor: Editor | null = null
    for (const known of await this.knownEditors()) {
      if ((await this.canonical(known.program)) === key) {
        editor = known
        break
      }
    }
    const custom = editor === null
    const chosen: Editor = editor ?? {
      id: customId(picked, this.platform),
      name: appName(picked, this.platform),
      kind: 'editor',
      program: picked,
    }
    const launchTarget =
      chosen.kind === 'terminal' && resolved.kind === 'file'
        ? pathApi(this.platform).dirname(resolved.path)
        : resolved.path
    await this.start(chosen, launchTarget)
    await this.update((state) => ({
      last: chosen.id,
      custom: custom
        ? [
            { id: chosen.id, name: chosen.name, path: chosen.program },
            ...state.custom.filter((item) => item.id !== chosen.id),
          ].slice(0, MAX_CUSTOM)
        : state.custom,
    }))
    return this.shown(chosen)
  }

  /** 等待 `editors.json` 完成当前所有排队的落盘写入。 */
  async flush(options?: JsonFileFlushOptions): Promise<void> {
    await this.state
    await this.writer.flush(options)
  }

  /** 返回本机已安装的已知应用以及仍然存在的用户自定义应用（去重）。 */
  private async installed(): Promise<Editor[]> {
    const [known, state] = await Promise.all([this.knownEditors(), this.load()])
    const programs = new Set(known.map((editor) => editor.program))
    const custom = await Promise.all(
      state.custom.map(async (item) =>
        !programs.has(item.path) && (await this.isApp(item.path))
          ? { id: item.id, name: item.name, kind: 'editor' as const, program: item.path }
          : null,
      ),
    )
    return [...known, ...custom.filter((editor) => editor !== null)]
  }

  private knownEditors(): Promise<Editor[]> {
    const now = this.now()
    if (!this.detected || now - this.detected.at >= DETECTION_TTL_MS) {
      this.detected = { at: now, editors: this.detect() }
    }
    return this.detected.editors
  }

  private async detect(): Promise<Editor[]> {
    const programs = await Promise.all(KNOWN_APPS.map((editor) => this.find(editor)))
    const seen = new Set<string>()
    const found: Editor[] = []
    KNOWN_APPS.forEach((editor, index) => {
      const program = programs[index]
      // 多个 Scheme 可能映射到同一应用，按路径去重只展示一次。
      if (!program || seen.has(program)) return
      seen.add(program)
      found.push({
        id: editor.id,
        name: editor.name,
        kind: editor.kind ?? 'editor',
        program,
      })
    })
    return found
  }

  /** 定位某已知应用的安装路径，未安装返回 null。 */
  private async find(editor: KnownEditor): Promise<string | null> {
    if (this.platform === 'darwin') {
      const registered = editor.scheme ? await this.appForScheme(editor.scheme) : null
      if (registered) return registered
      const folders = [
        '/Applications',
        path.posix.join(this.home, 'Applications'),
        ...(editor.macFolders ?? []),
      ]
      for (const folder of folders) {
        for (const bundle of editor.bundles) {
          const file = path.posix.join(folder, `${bundle}.app`)
          if ((await this.kind(file)) === 'directory') return file
        }
      }
      return null
    }
    if (this.platform === 'win32') {
      const registered = editor.scheme ? await this.appForScheme(editor.scheme) : null
      if (registered) return registered
      if (!editor.winCommands || editor.winCommands.length === 0) return null
      const searchPath = windowsSearchPath(this.env.PATH ?? this.env.Path, this.home, this.env)
      for (const command of editor.winCommands) {
        const found = await findCommand(command, {
          platform: this.platform,
          env: { ...this.env, PATH: searchPath, Path: searchPath },
          isExecutable: this.isExecutable,
        })
        if (found) return found
      }
      return null
    }
    if (!editor.command) return null
    return findCommand(editor.command, {
      platform: this.platform,
      env: { ...this.env, PATH: linuxSearchPath(this.env.PATH, this.home) },
      isExecutable: this.isExecutable,
    })
  }

  /** 校验所选路径是否为当前系统允许启动的应用程序包或可执行文件。 */
  private async isApp(file: string): Promise<boolean> {
    const extension = pathApi(this.platform).extname(file).toLowerCase()
    if (this.platform === 'darwin') {
      return extension === '.app' && (await this.kind(file)) === 'directory'
    }
    if (this.platform === 'win32') {
      return extension === '.exe' && (await this.kind(file)) === 'file'
    }
    return this.isExecutable(file)
  }

  private async canonical(file: string): Promise<string> {
    const real = await realpath(file).catch(() => pathApi(this.platform).resolve(file))
    return this.platform === 'win32' ? real.toLowerCase() : real
  }

  /** 校验渲染进程传入的目标路径：必须为非空、不含 NUL、绝对且实际存在的文件或目录。 */
  private async target(value: unknown): Promise<{ path: string; kind: 'file' | 'directory' }> {
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > PATH_MAX_CHARS ||
      value.includes('\0')
    ) {
      throw new Error(`A path to open must be a string of 1 to ${PATH_MAX_CHARS} characters`)
    }
    const normalized = this.platform === 'win32' ? normalizeWindowsUrlPathname(value) : value
    if (
      normalized.length === 0 ||
      normalized.length > PATH_MAX_CHARS ||
      normalized.includes('\0')
    ) {
      throw new Error(`A path to open must be a string of 1 to ${PATH_MAX_CHARS} characters`)
    }
    if (!pathApi(this.platform).isAbsolute(normalized)) {
      throw new Error('A path to open must be absolute')
    }
    const kind = await this.kind(normalized)
    if (kind === null) throw new Error(t('editors.notFileOrFolder', { path: normalized }))
    return { path: normalized, kind }
  }

  private async start(editor: Editor, file: string): Promise<void> {
    const spec = buildLaunchSpec(editor, file, this.platform)
    try {
      await this.launch(editor.program, file, spec)
    } catch (error) {
      log.warn(`Could not open ${file} in ${editor.program}: ${messageOf(error)}`)
      throw new Error(t('editors.openFailed', { editor: editor.name, reason: messageOf(error) }), {
        cause: error,
      })
    }
  }

  private async shown(editor: Editor): Promise<EditorApp> {
    return {
      id: editor.id,
      name: editor.name,
      kind: editor.kind,
      icon: await this.icon(editor.program),
    }
  }

  private icon(program: string): Promise<string | null> {
    if (this.readIcon) return this.readIcon(program)
    // Linux 命令通常无独立图标，GTK 仅返回通用文件类型图标。
    if (this.platform !== 'darwin' && this.platform !== 'win32') return Promise.resolve(null)
    let icon = this.icons.get(program)
    if (!icon) {
      // macOS 上使用缩略图读取 .app 自身图标，避免拿到通用文件图标。
      const read =
        this.platform === 'darwin'
          ? nativeImage.createThumbnailFromPath(program, { width: 32, height: 32 })
          : app.getFileIcon(program, { size: 'normal' })
      icon = read.then(
        (image) => (image.isEmpty() ? null : image.toDataURL()),
        (error: unknown) => {
          log.warn(`Could not read the icon of ${program}: ${messageOf(error)}`)
          return null
        },
      )
      this.icons.set(program, icon)
    }
    return icon
  }

  private load(): Promise<EditorsState> {
    this.state ??= readJsonFile(this.options.file).then((read) => {
      if (read.kind === 'ok') return parseState(read.value, this.platform)
      if (read.kind === 'unreadable') log.warn(`editors.json is unreadable: ${read.reason}`)
      if (read.kind === 'failed')
        holdUnread(this.options.file, read.reason, {
          writer: this.writer,
          log,
          take: (value) => {
            this.state = Promise.resolve(parseState(value, this.platform))
          },
        })
      return { last: null, custom: [] }
    })
    return this.state
  }

  /** 按顺序串行应用状态变更，保证每次修改都基于前一次结果落盘。 */
  private update(change: (state: EditorsState) => EditorsState): Promise<EditorsState> {
    this.state = this.load().then((state) => {
      const next = change(state)
      this.writer.schedule(next)
      return next
    })
    return this.state
  }
}
