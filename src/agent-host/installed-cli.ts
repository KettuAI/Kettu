// The CLI the user installed (Claude Code's, Codex's, Antigravity's `agy`, or the command of an npm
// package harness): found on PATH, resolved to a file that starts without a shell, asked its
// version and held against the oldest that runs.

import { open, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { InstalledCli, InstalledCliProblem, ProgramFailureCause } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { programFailure, runProgram, type ProgramOptions, type ProgramRun } from './adapter-install'
import { failureDetails } from './failure-output'
import { codexBinary, npmCodexEnv } from './codex-binary'
import { isDesktopAppBinary } from './desktop-app-binary'
import {
  findCommand,
  findCommands,
  getEnv,
  needsShell,
  type Env,
  type ListFolder,
} from './find-command'
import { t } from './i18n'
import { isTransientSpawnBusyFailure } from './spawn-retry'
import { compareVersions } from './versions'
import {
  resolveZCodeDesktopCli,
  zcodeBundledCliFromDesktopBinary,
  zcodeDesktopCliCandidates,
} from './zcode/desktop-cli'

/** File access, injected so tests can lay out any platform's install. */
export interface CliFiles {
  isFile(file: string): Promise<boolean>
  realpath(file: string): Promise<string>
  /** The file's text, or its first `limit` bytes. */
  readText(file: string, limit?: number): Promise<string>
}

async function readHead(file: string, limit: number): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
}

export const CLI_FILES: CliFiles = {
  isFile: async (file) => (await stat(file).catch(() => null))?.isFile() ?? false,
  realpath: (file) => realpath(file),
  readText: (file, limit) => (limit === undefined ? readFile(file, 'utf8') : readHead(file, limit)),
}

// npm's and pnpm's shims are under 1 KB; a larger `.cmd` is not one of theirs.
export const SHIM_LIMIT = 64 * 1024

/** The file an adapter runs for the user's CLI, and the variables that go with it. */
export interface ResolvedCli {
  path: string
  env: Record<string, string>
  /** The program that runs `path`, a script, such as Node.js; none when `path` runs by itself. */
  runner?: string
  /** Extra runtime arguments passed to `runner` before `path`. */
  runnerArgs?: string[]
}

/** The user's CLI a harness runs: passed to its SDK, or run itself. */
export interface AdapterCli {
  /** The command the user's CLI answers to on PATH. */
  command: string
  /**
   * The harness manifest key for this CLI when the harness's catalog id holds a separately
   * versioned package Kettu installs (such as `claude-cli` beside `claude-code`'s SDK).
   */
  manifestId?: string
  /**
   * The variable that names the program, which the user's environment may set to decide alone;
   * none for a CLI whose vendor has no such variable.
   */
  variable?: string
  /**
   * Where its vendor's installer puts it, looked in after PATH, as for an install the shell
   * profiles add to PATH only in new shells.
   */
  installedAt?(env: Env, platform: Platform): string[]
  /**
   * The SDK pins one CLI version exactly, so the CLI version an update check finds for a new SDK
   * is also the oldest that SDK runs.
   */
  pinsVersion: boolean
  /**
   * On Windows, requires a native `.exe`/`.com` binary rather than a `.cmd`/`.bat` script shim
   * (such as npm's `claude.cmd` wrapping `cli.js`).
   */
  requiresNativeWindowsBinary?: true
  /**
   * The file that runs without a shell, or null when there is none. `node` is the user's Node.js,
   * for a script that runs on it.
   */
  resolve(
    found: string,
    platform: Platform,
    files: CliFiles,
    node: string | null,
    env?: Env,
  ): Promise<ResolvedCli | null>
  /**
   * 当 PATH 上命中被拦截的桌面 GUI 应用二进制且未找到独立 CLI 时，尝试从桌面应用目录推导其
   * 内置 CLI 入口（例如 ZCode Desktop 的 `resources/glm/zcode.cjs`）。
   */
  bundledFromDesktop?(
    desktopFile: string,
    platform: Platform,
    files: CliFiles,
  ): Promise<string | null>
  /** The oldest CLI the SDK installed in `dir` runs, or null when it names none. */
  minimum?(dir: string, adapterPackage: string, files: CliFiles): Promise<string | null>
  /** The oldest version that runs, for a harness that runs the CLI itself. */
  oldest?: string
  /** Optional harness-specific version probe strategy for custom launchers/wrappers. */
  versionProbe?: CliProbeStrategy
}

const PRERELEASE_TEXT = String.raw`(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)`
const BUILD_TEXT = String.raw`(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)`
const VERSION_TEXT = String.raw`\d+\.\d+\.\d+${PRERELEASE_TEXT}?${BUILD_TEXT}?`
const FIRST_VERSION = new RegExp(String.raw`\b[vV]?(${VERSION_TEXT})`)
const CLAUDE_CODE_VERSION_LINE = new RegExp(
  String.raw`^[vV]?(${VERSION_TEXT})\s*\(Claude Code\)$`,
  'i',
)

/** The first `x.y.z` in what `--version` printed, with or without a leading `v`/`V`. */
export function parseCliVersion(output: string): string | null {
  return FIRST_VERSION.exec(output)?.[1] ?? null
}

/**
 * Parses official Claude Code `--version` output (`<semver> (Claude Code)`). Returns null for
 * third-party wrapper/launcher outputs such as bare `1.9.0` so detection can verify the underlying
 * Claude Code version instead of mistaking the launcher version for Claude Code.
 */
export function parseClaudeCodeVersion(output: string): string | null {
  for (const raw of output.split(/\r?\n/)) {
    const match = CLAUDE_CODE_VERSION_LINE.exec(raw.trim())
    if (match?.[1]) return match[1]
  }
  return null
}

export const CLAUDE_INIT_REQUEST_ID = 'kettu-version-probe'
export const CLAUDE_INIT_PROBE_ARGS = [
  '--output-format',
  'stream-json',
  '--verbose',
  '--input-format',
  'stream-json',
  '--setting-sources=',
  '--strict-mcp-config',
  '--no-session-persistence',
] as const

const CLAUDE_INIT_REQUEST = `${JSON.stringify({
  type: 'control_request',
  request_id: CLAUDE_INIT_REQUEST_ID,
  request: { subtype: 'initialize' },
})}\n`

export type ClaudeInitProbeMessage =
  { kind: 'version'; version: string } | { kind: 'error'; reason: string }

/** Parses one NDJSON line from Claude Code's stream-json initialize handshake. */
export function parseClaudeInitLine(line: string): ClaudeInitProbeMessage | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const msg = parsed as Record<string, unknown>
  if (msg.type === 'control_response' && msg.response && typeof msg.response === 'object') {
    const response = msg.response as Record<string, unknown>
    if (typeof response.request_id === 'string' && response.request_id !== CLAUDE_INIT_REQUEST_ID) {
      return null
    }
    if (
      response.subtype === 'success' &&
      response.response &&
      typeof response.response === 'object'
    ) {
      const body = response.response as Record<string, unknown>
      if (typeof body.claude_code_version === 'string') {
        const version = parseCliVersion(body.claude_code_version)
        if (version) return { kind: 'version', version }
      }
      return { kind: 'error', reason: '' }
    }
    if (response.subtype === 'error') {
      const reason = typeof response.error === 'string' ? response.error.trim() : ''
      return { kind: 'error', reason }
    }
  }
  if (
    msg.type === 'system' &&
    msg.subtype === 'init' &&
    typeof msg.claude_code_version === 'string'
  ) {
    const version = parseCliVersion(msg.claude_code_version)
    if (version) return { kind: 'version', version }
  }
  return null
}

/** Parses Claude Code's runtime version from buffered stream-json stdout. */
export function parseClaudeInitVersion(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const parsed = parseClaudeInitLine(line)
    if (parsed?.kind === 'version') return parsed.version
  }
  return null
}

const RUNTIME_BIN_RE = /^(?:node|bun)(?:\.exe)?$/i
const MAX_SHIM_DEPTH = 3

/**
 * When `file` points inside an Electron `.asar` archive (e.g. `...\app.asar\...\cli.js`),
 * returns the `.asar` archive file path on disk; otherwise null.
 */
export function asarArchiveOf(file: string, platform: Platform): string | null {
  const sep = platform === 'win32' ? '[\\\\/]' : '/'
  const match = new RegExp(`^(.*?\\.asar)${sep}.+$`, 'i').exec(file)
  return match?.[1] ?? null
}

function expandCmdVars(raw: string, dp0: string, vars: ReadonlyMap<string, string>): string {
  let out = raw.replace(/%~dp0/gi, dp0)
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (full, name: string) => {
      const val = vars.get(name.toUpperCase())
      if (val === undefined) return full
      changed = true
      return val
    })
    if (!changed) break
  }
  return out
}

function splitCmdTokens(line: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++
    if (i >= line.length) break
    let token = ''
    let inQuotes = false
    while (i < line.length) {
      const ch = line[i]!
      if (ch === '"') {
        inQuotes = !inQuotes
        i++
        continue
      }
      if (!inQuotes && /\s/.test(ch)) break
      token += ch
      i++
    }
    if (token) tokens.push(token)
  }
  return tokens
}

/**
 * Parses a Windows `.cmd` / `.bat` wrapper that sets `ELECTRON_RUN_AS_NODE=1` and invokes an
 * Electron desktop executable against a JS entry script (including entries inside `app.asar`),
 * such as DeepSeek Harness Desktop's `dsh.cmd`.
 */
export function electronCmdShim(
  text: string,
  shim: string,
  env?: Env,
): (ResolvedCli & { runner: string }) | null {
  const lines = text.split(/\r?\n/)
  const shimDir = path.win32.dirname(shim)
  const dp0 = shimDir.endsWith('\\') ? shimDir : `${shimDir}\\`
  const vars = new Map<string, string>()
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string') vars.set(key.toUpperCase(), value)
    }
  }
  vars.set('DP0', dp0)
  let electronRunAsNode = false

  for (const raw of lines) {
    const line = raw.trim()
    if (!line || /^@?rem\b/i.test(line) || line.startsWith('::')) continue
    if (/^@?set\s+"?ELECTRON_RUN_AS_NODE\s*=\s*1"?$/i.test(line)) {
      electronRunAsNode = true
      continue
    }
    const forSet =
      /^@?for\s+%%[A-Za-z]\s+in\s+\(\s*"([^"\r\n]+)"\s*\)\s+do\s+@?set\s+"?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*%%~f[A-Za-z]"?$/i.exec(
        line,
      )
    if (forSet) {
      const expanded = expandCmdVars(forSet[1]!, dp0, vars)
      if (!expanded.includes('%')) {
        vars.set(forSet[2]!.toUpperCase(), path.win32.resolve(shimDir, expanded))
      }
      continue
    }
    const assign =
      /^@?set\s+(?:"([A-Za-z_][A-Za-z0-9_]*)=([^"\r\n]*)"|([A-Za-z_][A-Za-z0-9_]*)=([^\r\n]*))$/i.exec(
        line,
      )
    if (assign) {
      const name = (assign[1] ?? assign[3] ?? '').toUpperCase()
      const value = expandCmdVars((assign[2] ?? assign[4] ?? '').trim(), dp0, vars)
      if (name && !value.includes('%')) vars.set(name, value)
    }
  }

  if (!electronRunAsNode) return null

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]!.trim()
    if (!raw || /^@?rem\b/i.test(raw) || raw.startsWith('::')) continue
    if (!raw.includes('%*')) continue
    const stripped = raw
      .replace(/^@+/, '')
      .replace(/^call\s+/i, '')
      .trim()
    const expanded = expandCmdVars(stripped, dp0, vars)
    const tokens = splitCmdTokens(expanded)
    const starIndex = tokens.indexOf('%*')
    if (starIndex < 2) continue
    const beforeStar = tokens.slice(0, starIndex)
    const runnerToken = beforeStar[0]!
    if (
      runnerToken.includes('%') ||
      !/\.exe$/i.test(runnerToken) ||
      RUNTIME_BIN_RE.test(path.win32.basename(runnerToken))
    ) {
      continue
    }
    const scriptToken = beforeStar.at(-1)!
    if (scriptToken.includes('%') || !/\.(?:cjs|mjs|js)$/i.test(scriptToken)) continue
    const runnerArgs = beforeStar.slice(1, -1)
    if (runnerArgs.some((arg) => arg.includes('%'))) continue
    const runner = path.win32.isAbsolute(runnerToken)
      ? path.win32.normalize(runnerToken)
      : path.win32.resolve(shimDir, runnerToken)
    const script = path.win32.isAbsolute(scriptToken)
      ? path.win32.normalize(scriptToken)
      : path.win32.resolve(shimDir, scriptToken)
    return {
      path: script,
      runner,
      ...(runnerArgs.length > 0 ? { runnerArgs } : {}),
      env: { ELECTRON_RUN_AS_NODE: '1' },
    }
  }
  return null
}

/** 检查脚本是否包含除常规 shim 临时变量外的自定义 SET 赋值，避免误拆解带环境变量逻辑的自定义 wrapper。 */
function hasCustomSet(lines: readonly string[]): boolean {
  for (const raw of lines) {
    const line = raw.trim()
    const match = /^@?set\s+"?([A-Za-z_][A-Za-z0-9_]*)\s*=/i.exec(line)
    if (!match) continue
    const name = match[1]!.toUpperCase()
    if (name === 'DP0' || name === '_PROG' || name === 'PATHEXT' || name === 'ERRORLEVEL') continue
    if (name.startsWith('_PNPM_')) continue
    if (name === 'NODE_PATH' && /node_modules[\\/]\.pnpm[\\/]node_modules/i.test(line)) continue
    return true
  }
  return false
}

/**
 * 解析 Windows `.cmd` / `.bat` shim 指向的目标文件：
 * 1. 优先识别 npm / pnpm 常见的 `%dp0%\...` 与 `%~dp0\...` 相对路径；
 * 2. 若未命中且不含自定义 SET 环境赋值，再识别 pnpm 12 跨盘绝对路径及 Yarn Classic / Scoop 等透传 `%*` 的转发脚本。
 */
export function shimTarget(text: string, shim: string): string | null {
  // pnpm 12 batchless shims escape `!` / `^` in target paths using `%_PNPM_ESC%`.
  const normalizedText = text.includes('_PNPM_ESC') ? text.replaceAll('%_PNPM_ESC%', '') : text
  const quoted = [...normalizedText.matchAll(/"%~?dp0%?[\\/]*([^"%\\/][^"%]*)"/gi)].map(
    (match) => match[1] ?? '',
  )
  const relativeTarget = quoted
    .filter((file) => !RUNTIME_BIN_RE.test(path.win32.basename(file)))
    .at(-1)
  if (relativeTarget) return path.win32.resolve(path.win32.dirname(shim), relativeTarget)

  const lines = normalizedText.split(/\r?\n/)
  if (hasCustomSet(lines)) return null
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line || /^@?rem\b/i.test(line) || line.startsWith('::')) continue
    if (!line.includes('%*')) continue
    const absMatches = [...line.matchAll(/"([A-Za-z]:\\[^"%]+)"/g)].map((match) => match[1] ?? '')
    const absTarget = absMatches
      .filter((file) => !RUNTIME_BIN_RE.test(path.win32.basename(file)))
      .at(-1)
    if (absTarget) return path.win32.normalize(absTarget)
  }
  return null
}

/** Windows 下返回可直接启动的 `.exe`/`.com` 或展开最多 3 层 `.cmd`/`.bat` shim 后的目标文件；其他平台原样返回。 */
async function startable(
  found: string,
  platform: Platform,
  files: CliFiles,
): Promise<string | null> {
  if (platform !== 'win32') return found
  let current = found
  const visited = new Set<string>()
  for (let depth = 0; depth <= MAX_SHIM_DEPTH; depth++) {
    const ext = path.win32.extname(current).toLowerCase()
    if (ext === '.exe' || ext === '.com') return current
    if (ext !== '.cmd' && ext !== '.bat') return depth > 0 ? current : null
    if (depth === MAX_SHIM_DEPTH) return null
    const key = current.toLowerCase()
    if (visited.has(key)) return null
    visited.add(key)
    const text = await files.readText(current, SHIM_LIMIT).catch(() => null)
    const target = text === null ? null : shimTarget(text, current)
    if (!target || !(await files.isFile(target))) return null
    current = target
  }
  return null
}

const SCRIPT_EXT_RE = /\.(?:cjs|mjs|js)$/i

/** Whether `file` is a Node.js JavaScript entry point (`.cjs`, `.mjs`, or `.js`). */
export function isNodeScriptFile(file: string): boolean {
  return SCRIPT_EXT_RE.test(file)
}

/**
 * Resolves a Node.js script entry point (`.cjs`, `.mjs`, `.js`) to a runnable `ResolvedCli`.
 * On Windows, prefers `node.exe` beside the shim or script and falls back to the user's Node.js,
 * returning `null` when no Node runner is available so Windows never spawns `.cjs`/`.js`/`.mjs`
 * directly (`ENOEXEC`/`EINVAL`). On POSIX, runs through `node` when available so 0644 or
 * shebang-less scripts still launch cleanly.
 */
export async function resolveNodeScriptCli(
  file: string,
  platform: Platform,
  files: Pick<CliFiles, 'isFile'>,
  node: string | null,
  shimDir?: string,
): Promise<ResolvedCli | null> {
  if (!SCRIPT_EXT_RE.test(file)) return null
  if (platform === 'win32') {
    const scriptDir = path.win32.dirname(file)
    const dirs =
      shimDir && shimDir.toLowerCase() !== scriptDir.toLowerCase()
        ? [shimDir, scriptDir]
        : [scriptDir]
    for (const dir of dirs) {
      const beside = path.win32.join(dir, 'node.exe')
      if (await files.isFile(beside)) return { path: file, env: {}, runner: beside }
    }
    return node ? { path: file, env: {}, runner: node } : null
  }
  return node ? { path: file, env: {}, runner: node } : { path: file, env: {} }
}

function isWindowsProgram(file: string): boolean {
  return /\.(?:exe|com)$/i.test(file)
}

/** `~/.local/bin/<command>` off Windows, from the home folder the environment names. */
function localBin(env: Env, platform: Platform, command: string): string {
  const home = getEnv(env, 'HOME', platform) ?? os.homedir()
  return path.posix.join(home, '.local', 'bin', command)
}

// Its install script puts `claude` in `~/.local/bin` (and legacy `claude migrate-installer` in
// `~/.claude/local`), or `%USERPROFILE%\.local\bin` on Windows.
// Enforce only the fixed stream-json / apply_flag_settings protocol floor rather than locking the
// user's CLI to the SDK package's rolling `claudeCodeVersion`.
export const CLAUDE_CLI: AdapterCli = {
  command: 'claude',
  manifestId: 'claude-cli',
  variable: 'CLAUDE_CODE_EXECUTABLE',
  pinsVersion: false,
  requiresNativeWindowsBinary: true,
  oldest: '2.1.50',
  versionProbe: 'claude-code',
  installedAt: (env, platform) => {
    if (platform !== 'win32') {
      const home = getEnv(env, 'HOME', platform) ?? os.homedir()
      return [
        localBin(env, platform, 'claude'),
        path.posix.join(home, '.claude', 'local', 'claude'),
      ]
    }
    const profile = getEnv(env, 'USERPROFILE', platform)
    return profile ? [path.win32.join(profile, '.local', 'bin', 'claude')] : []
  },
  // The SDK spawns it as a program, so on Windows it must be one itself.
  resolve: async (found, platform, files) => {
    const file = await startable(found, platform, files)
    return file && (platform !== 'win32' || isWindowsProgram(file)) ? { path: file, env: {} } : null
  },
}

// Its install scripts put `codex` in `~/.local/bin` by default, and in
// `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` on Windows.
export const CODEX_CLI: AdapterCli = {
  command: 'codex',
  variable: 'CODEX_PATH',
  pinsVersion: false,
  requiresNativeWindowsBinary: true,
  // The app-server protocol the mapping is written against.
  oldest: '0.166.0',
  installedAt: (env, platform) => {
    if (platform !== 'win32') return [localBin(env, platform, 'codex')]
    const paths: string[] = []
    const local = getEnv(env, 'LOCALAPPDATA', platform)
    if (local) {
      paths.push(path.win32.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex'))
    }
    const codexHome = getEnv(env, 'CODEX_HOME', platform)?.trim()
    const profile = getEnv(env, 'USERPROFILE', platform)
    const standaloneBase = codexHome || (profile ? path.win32.join(profile, '.codex') : null)
    if (standaloneBase) {
      paths.push(
        path.win32.join(standaloneBase, 'packages', 'standalone', 'current', 'bin', 'codex'),
        path.win32.join(standaloneBase, 'packages', 'standalone', 'current', 'codex'),
      )
    }
    return paths
  },
  resolve: async (found, platform, files) => {
    const file =
      platform === 'win32' && /\.js$/i.test(found) ? found : await startable(found, platform, files)
    if (!file) return null
    // npm's codex.js only finds the platform's binary and starts it, so Kettu runs that.
    const real = await files.realpath(file).catch(() => file)
    const p = platform === 'win32' ? path.win32 : path.posix
    const tail = real.split(/[\\/]/).slice(-4).join('/')
    if ((platform === 'win32' ? tail.toLowerCase() : tail) === '@openai/codex/bin/codex.js') {
      const root = p.dirname(p.dirname(real))
      const binary = await codexBinary(root, platform, null, files.isFile)
      if (binary) return { path: binary, env: npmCodexEnv(root) }
      // Off Windows codex.js runs by its shebang, and says itself what is missing.
      return platform === 'win32' ? null : { path: file, env: {} }
    }
    return platform !== 'win32' || isWindowsProgram(file) ? { path: file, env: {} } : null
  },
}

// The Antigravity CLI's own ACP mode, `agy acp`. Its installer puts `agy` in `~/.local/bin`, or in
// `%LOCALAPPDATA%\agy\bin` on Windows, and adds that folder to PATH in the shell profiles; some
// setups also keep `agy` under `~/.gemini/bin` (`%USERPROFILE%\.gemini\bin`).
export const AGY_CLI: AdapterCli = {
  command: 'agy',
  pinsVersion: false,
  requiresNativeWindowsBinary: true,
  // The version whose ACP mode was checked: session folders, sign-in, options and MCP.
  oldest: '1.5.9',
  resolve: async (found, platform, files) => {
    const file = await startable(found, platform, files)
    return file && (platform !== 'win32' || isWindowsProgram(file)) ? { path: file, env: {} } : null
  },
  installedAt: (env, platform) => {
    if (platform === 'win32') {
      const paths: string[] = []
      const local = getEnv(env, 'LOCALAPPDATA', platform)
      if (local) paths.push(path.win32.join(local, 'agy', 'bin', 'agy'))
      const profile = getEnv(env, 'USERPROFILE', platform)
      if (profile) paths.push(path.win32.join(profile, '.gemini', 'bin', 'agy'))
      return paths
    }
    const home = getEnv(env, 'HOME', platform) ?? os.homedir()
    return [localBin(env, platform, 'agy'), path.posix.join(home, '.gemini', 'bin', 'agy')]
  },
}

// OpenCode 2, which Kettu reads providers and accounts from through its native API; OpenCode 1
// has none of it. The oldest is the version that was checked. The program runs as found, a `.cmd`
// shim on Windows included, since Kettu starts it through the shell as it always did.
export const OPENCODE_CLI: AdapterCli = {
  command: 'opencode',
  pinsVersion: false,
  oldest: '2.0.32',
  resolve: async (found, platform, files, node) => {
    if (SCRIPT_EXT_RE.test(found)) {
      return resolveNodeScriptCli(found, platform, files, node)
    }
    return { path: found, env: {} }
  },
  // 官方安装脚本默认将 opencode 安装到用户主目录下的 .opencode/bin，Windows 同样补充兜底探测。
  installedAt: (env, platform) => {
    if (platform === 'win32') {
      const profile = getEnv(env, 'USERPROFILE', platform)
      return profile ? [path.win32.join(profile, '.opencode', 'bin', 'opencode')] : []
    }
    const home = getEnv(env, 'HOME', platform) ?? os.homedir()
    return [path.posix.join(home, '.opencode', 'bin', 'opencode')]
  },
}

// ZCode 命令行版（zai-org/ZCode）：优先探测独立安装路径（~/.local/bin/zcode、~/.zcode/runtime/bin/zcode.mjs），
// 缺省兜底探测 ZCode Desktop 自带 CLI（如 /opt/ZCode/resources/glm/zcode.cjs，配 ELECTRON_RUN_AS_NODE=1 与 provider config）。
export const ZCODE_CLI: AdapterCli = {
  command: 'zcode',
  variable: 'ZCODE_EXECUTABLE',
  pinsVersion: false,
  installedAt: (env, platform) => {
    const desktopCandidates = zcodeDesktopCliCandidates(env, platform)
    if (platform === 'win32') {
      const profile = getEnv(env, 'USERPROFILE', platform)
      const standalone = profile
        ? [
            path.win32.join(profile, '.local', 'bin', 'zcode'),
            path.win32.join(profile, '.zcode', 'runtime', 'bin', 'zcode.mjs'),
          ]
        : []
      return [...standalone, ...desktopCandidates]
    }
    const home = getEnv(env, 'HOME', platform) ?? os.homedir()
    return [
      localBin(env, platform, 'zcode'),
      path.posix.join(home, '.zcode', 'runtime', 'bin', 'zcode.mjs'),
      ...desktopCandidates,
    ]
  },
  bundledFromDesktop: zcodeBundledCliFromDesktopBinary,
  resolve: async (found, platform, files, node, env) => {
    // 直接传入的 JS/CJS/MJS 入口脚本（包括 Windows 上的 zcode.mjs / zcode.cjs）无需经 `.cmd` shim 展开。
    const file = SCRIPT_EXT_RE.test(found) ? found : await startable(found, platform, files)
    if (!file) return null
    if (SCRIPT_EXT_RE.test(file)) {
      const desktopCli = await resolveZCodeDesktopCli(file, platform, files, node, env)
      if (desktopCli) return desktopCli
      return resolveNodeScriptCli(
        file,
        platform,
        files,
        node,
        platform === 'win32' ? path.win32.dirname(found) : undefined,
      )
    }
    return platform !== 'win32' || isWindowsProgram(file) ? { path: file, env: {} } : null
  },
}

/**
 * The user's own install of the command an npm package harness publishes, such as DeepSeek
 * Harness's `dsh`: off Windows as found, which runs by its shebang. On Windows an `.exe`, or the
 * file an npm or pnpm shim starts, a script running on the Node.js beside the shim as the shim
 * would, else on the user's. `installedAt` is where its vendor's installer puts it off Windows,
 * from the home folder.
 */
export function packageCli(command: string, installedAt: readonly string[] = []): AdapterCli {
  return {
    command,
    pinsVersion: false,
    resolve: async (found, platform, files, node, env) => {
      if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(found)) {
        const text = await files.readText(found, SHIM_LIMIT).catch(() => null)
        const electron = text === null ? null : electronCmdShim(text, found, env)
        if (electron && (await files.isFile(electron.runner))) {
          const asar = asarArchiveOf(electron.path, platform)
          const scriptExists =
            (await files.isFile(electron.path)) || (asar !== null && (await files.isFile(asar)))
          if (scriptExists) return electron
        }
      }
      const file = SCRIPT_EXT_RE.test(found) ? found : await startable(found, platform, files)
      if (!file) return null
      if (SCRIPT_EXT_RE.test(file)) {
        return resolveNodeScriptCli(
          file,
          platform,
          files,
          node,
          platform === 'win32' ? path.win32.dirname(found) : undefined,
        )
      }
      if (platform !== 'win32' || isWindowsProgram(file)) {
        return { path: file, env: {} }
      }
      const beside = path.win32.join(path.win32.dirname(found), 'node.exe')
      const runner = (await files.isFile(beside)) ? beside : node
      return runner ? { path: file, env: {}, runner } : null
    },
    ...(installedAt.length > 0
      ? {
          // 官方脚本默认安装路径在 Windows 上以 USERPROFILE 为根拼接，避免未刷新 PATH 时漏检。
          installedAt: (env: Env, platform: Platform) => {
            if (platform === 'win32') {
              const profile = getEnv(env, 'USERPROFILE', platform)
              if (!profile) return []
              return installedAt.map((file) => path.win32.join(profile, ...file.split('/')))
            }
            const home = getEnv(env, 'HOME', platform) ?? os.homedir()
            return installedAt.map((file) => path.posix.join(home, file))
          },
        }
      : {}),
  }
}

export type CliProbeStrategy = 'claude-code'

export interface CliProbeOptions {
  strategy?: CliProbeStrategy
}

export type CliVersion =
  | {
      version: string
      /**
       * True when `<program> --version` did not identify as the harness's own CLI and the real
       * version came from a runtime/subcommand fallback (e.g. a custom launcher/proxy).
       */
      customLauncher?: true
    }
  | { error: string; output?: string; cause?: ProgramFailureCause }
/** Asks `<program> <words> --version`; `words` name the script a runner such as Node.js runs. */
export type CliProbe = (
  program: string,
  env: Env,
  words?: readonly string[],
  options?: CliProbeOptions,
) => Promise<CliVersion>

type TransientFailure = 'timeout' | 'start' | 'busy' | 'signal' | null

function transientOf(result: ProgramRun): TransientFailure {
  if (result.timedOut) return 'timeout'
  if (result.error) {
    return isTransientSpawnBusyFailure(result.errorCode, result.error) ? 'busy' : 'start'
  }
  if (result.signal || result.aborted) return 'signal'
  return null
}

export interface CliVersionsOptions {
  platform: Platform
  timeoutMs?: number
  run?(options: ProgramOptions): Promise<ProgramRun>
  stat?(file: string): Promise<{ size: number; mtimeMs: number } | null>
  /** Identifies desktop GUI app binaries without spawning them; defaults to static file checks. */
  isDesktopApp?(file: string): Promise<boolean>
}

/**
 * `<program> --version`, asked again only when the file changes, as a CLI that updates itself does.
 * A timeout, a start that failed or a signal is asked once more at once, since the first run of a
 * fresh binary can be slow while it is scanned. Failing the same way twice, it is kept like any
 * other answer, so a program that hangs costs one wait, not one per detection; failing another
 * way, it is not kept. `clear()` (explicit checks, update checks, and Reload environment) asks
 * again either way, including for wrapper or shim scripts whose own `stat` does not change.
 */
export class CliVersions {
  private readonly answers = new Map<string, Promise<CliVersion>>()

  constructor(private readonly options: CliVersionsOptions) {}

  clear(): void {
    this.answers.clear()
  }

  async probe(
    program: string,
    env: Env,
    words: readonly string[] = [],
    options?: CliProbeOptions,
  ): Promise<CliVersion> {
    // A script changes, not the runner that runs it. For entries packed inside an Electron `.asar`
    // archive (which Node's `stat` cannot descend into), stat the archive file itself.
    const file = words.at(-1) ?? program
    const statFile = this.options.stat ?? ((target: string) => stat(target).catch(() => null))
    const asar = asarArchiveOf(file, this.options.platform)
    const info = (await statFile(file)) ?? (asar ? await statFile(asar) : null)
    if (!info) return { error: t('agent.program.fileNotFound', { file }) }
    const strategy = options?.strategy
    const key = [strategy ?? '', program, ...words, info.size, info.mtimeMs].join('\0')
    let answer = this.answers.get(key)
    if (!answer) {
      const checkDesktopApp =
        this.options.isDesktopApp ??
        ((candidate: string) => isDesktopAppBinary(candidate, this.options.platform))
      const asked: Promise<CliVersion> = Promise.resolve().then(async () => {
        // Never spawn a desktop GUI executable (e.g. Antigravity.exe) to ask `--version`.
        if (words.length === 0 && (await checkDesktopApp(program))) {
          return { error: t('agent.program.desktopApp', { file: program }) }
        }
        const askOnce = () =>
          strategy === 'claude-code'
            ? this.askClaude(program, words, env)
            : this.ask(program, words, env)
        const first = await askOnce()
        if (!first.transient) return first.answer
        if (first.transient === 'busy' && !this.options.run) {
          // `runProgram` already retried transient EBUSY/ETXTBSY with backoff; never cache a
          // persistent busy lock permanently for this binary stat.
          if (this.answers.get(key) === asked) this.answers.delete(key)
          return first.answer
        }
        const second = await askOnce()
        const kept =
          !second.transient || (second.transient !== 'busy' && second.transient === first.transient)
        if (!kept && this.answers.get(key) === asked) this.answers.delete(key)
        return second.answer
      })
      answer = asked
      this.answers.set(key, answer)
    }
    return answer
  }

  /** The answer, and how it failed when asking again might well answer otherwise. */
  private async ask(
    program: string,
    words: readonly string[],
    env: Env,
  ): Promise<{ answer: CliVersion; transient: TransientFailure }> {
    const timeoutMs = this.options.timeoutMs ?? 10_000
    const name = path.basename(words.at(-1) ?? program).replace(/\.(?:exe|com)$/i, '')
    const result = await (this.options.run ?? runProgram)({
      program,
      args: [...words, '--version'],
      cwd: os.homedir(),
      env,
      platform: this.options.platform,
      timeoutMs,
    })
    const failure = programFailure(name, result, timeoutMs)
    const transient = transientOf(result)
    if (failure) {
      return { answer: { error: failure, ...failureDetails(result.output.toString()) }, transient }
    }
    const version = parseCliVersion(result.stdout)
    const answer = version ? { version } : { error: t('agent.program.noVersion', { name }) }
    return { answer, transient: null }
  }

  /**
   * Resolves a Claude Code executable's version. Official Claude Code prints `<ver> (Claude Code)`
   * directly on `--version` (fast path). Custom launchers/proxies print their own version or reject
   * `--version`, so we fall back to Claude Code's stream-json `initialize` handshake (matching the
   * Agent SDK) and then `cli --version` (only accepting official `(Claude Code)` output).
   */
  private async askClaude(
    program: string,
    words: readonly string[],
    env: Env,
  ): Promise<{ answer: CliVersion; transient: TransientFailure }> {
    const timeoutMs = this.options.timeoutMs ?? 10_000
    const name = path.basename(words.at(-1) ?? program).replace(/\.(?:exe|com)$/i, '')
    const run = this.options.run ?? runProgram
    const flagResult = await run({
      program,
      args: [...words, '--version'],
      cwd: os.homedir(),
      env,
      platform: this.options.platform,
      timeoutMs,
    })
    const flagFailure = programFailure(name, flagResult, timeoutMs)
    const flagTransient = transientOf(flagResult)
    if (flagTransient) return { answer: { error: flagFailure! }, transient: flagTransient }
    if (!flagFailure) {
      const direct = parseClaudeCodeVersion(flagResult.stdout)
      if (direct) return { answer: { version: direct }, transient: null }
    }

    const init = await this.askClaudeInit(program, words, env, name, timeoutMs)
    if (init.version) {
      return { answer: { version: init.version, customLauncher: true }, transient: null }
    }

    if (!init.startError) {
      const cliResult = await run({
        program,
        args: [...words, 'cli', '--version'],
        cwd: os.homedir(),
        env,
        platform: this.options.platform,
        timeoutMs,
      })
      if (!programFailure(name, cliResult, timeoutMs)) {
        const forwarded = parseClaudeCodeVersion(cliResult.stdout)
        if (forwarded) {
          return { answer: { version: forwarded, customLauncher: true }, transient: null }
        }
      }
    }

    const reason = init.error ?? flagFailure ?? t('agent.program.noVersion', { name })
    const details = !init.error && flagFailure ? failureDetails(flagResult.output.toString()) : {}
    return { answer: { error: reason, ...details }, transient: init.transient }
  }

  /**
   * Performs a minimal Claude Code stream-json `initialize` handshake with settings, hooks, MCP
   * servers, and session persistence disabled, terminating the child as soon as `claude_code_version`
   * arrives.
   */
  private async askClaudeInit(
    program: string,
    words: readonly string[],
    env: Env,
    name: string,
    timeoutMs: number,
  ): Promise<{
    version: string | null
    error: string | null
    transient: TransientFailure
    startError: boolean
  }> {
    const run = this.options.run ?? runProgram
    const abort = new AbortController()
    let pending = ''
    let detected: string | null = null
    let initError: string | null = null
    let selfAborted = false
    const inspectLine = (line: string): void => {
      if (detected || selfAborted) return
      const parsed = parseClaudeInitLine(line)
      if (!parsed) return
      if (parsed.kind === 'version') {
        detected = parsed.version
        selfAborted = true
        abort.abort()
      } else {
        initError = parsed.reason || null
        selfAborted = true
        abort.abort()
      }
    }
    const result = await run({
      program,
      args: [...words, ...CLAUDE_INIT_PROBE_ARGS],
      cwd: os.homedir(),
      env,
      platform: this.options.platform,
      timeoutMs,
      signal: abort.signal,
      input: CLAUDE_INIT_REQUEST,
      keepStdinOpen: true,
      onStdout: (chunk) => {
        pending += chunk
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) inspectLine(line)
      },
    })
    if (!detected && pending) inspectLine(pending)
    if (!detected && result.stdout) {
      for (const line of result.stdout.split(/\r?\n/)) {
        const parsed = parseClaudeInitLine(line)
        if (parsed?.kind === 'version') {
          detected = parsed.version
          break
        }
        if (parsed?.kind === 'error' && parsed.reason) {
          initError ??= parsed.reason
        }
      }
    }
    if (detected) {
      return { version: detected, error: null, transient: null, startError: false }
    }
    if (selfAborted) {
      return { version: null, error: initError, transient: null, startError: false }
    }
    return {
      version: null,
      error: initError ?? programFailure(name, result, timeoutMs),
      transient: transientOf(result),
      startError: Boolean(result.error),
    }
  }
}

export interface FoundCli {
  installed: InstalledCli
  /** What the launch passes besides the variable. */
  env: Record<string, string>
  /** The program that runs the CLI, a script, such as Node.js. */
  runner?: string
  /** Extra runtime arguments passed to `runner` before the CLI script path. */
  runnerArgs?: string[]
  /**
   * True when the executable is a custom launcher/wrapper whose `--version` did not identify as the
   * harness's own CLI, so harness self-update commands must not be run against it.
   */
  customLauncher?: true
}

export interface FindCliContext {
  platform: Platform
  env: Env
  /** The program picked in Settings, which stands in for the one on PATH. */
  binaryOverride?: string | null
  /** The user's Node.js, which runs a script the CLI resolves to. */
  node?: { nodePath: string | null }
  isExecutable(file: string): Promise<boolean>
  listFolder?: ListFolder
  /** Identifies desktop GUI app binaries without spawning them; defaults to static file checks. */
  isDesktopApp?(file: string): Promise<boolean>
  files: CliFiles
  probe: CliProbe
}

function answered(
  found: Pick<InstalledCli, 'path' | 'variable'>,
  answer: CliVersion | null,
): InstalledCli {
  if (answer && 'error' in answer) {
    const { error: reason, ...details } = answer
    return { ...found, version: null, problem: { kind: 'failed', reason, ...details } }
  }
  return { ...found, version: answer?.version ?? null, problem: null }
}

function isCustomLauncher(answer: CliVersion | null): boolean {
  return !!answer && !('error' in answer) && answer.customLauncher === true
}

function probeForCli(
  cli: AdapterCli,
  ctx: Pick<FindCliContext, 'probe'>,
  program: string,
  env: Env,
  words?: readonly string[],
): Promise<CliVersion> {
  if (cli.versionProbe) {
    return ctx.probe(program, env, words, { strategy: cli.versionProbe })
  }
  return words ? ctx.probe(program, env, words) : ctx.probe(program, env)
}

/** 查找固定路径候选；对通过 runner 运行的 JS 脚本（如 0644 权限的 `zcode.cjs`）允许普通文件命中。 */
async function findCandidateFile(file: string, ctx: FindCliContext): Promise<string | null> {
  const found = await findCommand(file, ctx)
  if (found) return found
  if (SCRIPT_EXT_RE.test(file) && (await ctx.files.isFile(file))) return file
  return null
}

/** The programs of the CLI's command: each on PATH in order, then where its installer puts it. */
async function* candidates(cli: AdapterCli, ctx: FindCliContext): AsyncGenerator<string> {
  yield* findCommands(cli.command, ctx)
  for (const file of cli.installedAt?.(ctx.env, ctx.platform) ?? []) {
    const found = await findCandidateFile(file, ctx)
    if (found) yield found
  }
}

/**
 * The user's CLI as the adapter would run it, with its version or why it cannot run. The program
 * the environment names or the one picked in Settings is the only one; otherwise the first program
 * found that is `usable`, by default one whose version it says, else the first found, which says
 * why none runs. Programs after the first usable one are never asked.
 */
export async function findInstalledCli(
  cli: AdapterCli,
  ctx: FindCliContext,
  usable: (found: FoundCli) => boolean | Promise<boolean> = (found) => !found.installed.problem,
): Promise<FoundCli | null> {
  const named = cli.variable ? getEnv(ctx.env, cli.variable, ctx.platform)?.trim() : undefined
  if (cli.variable && named) {
    const checkDesktopApp =
      ctx.isDesktopApp ?? ((candidate: string) => isDesktopAppBinary(candidate, ctx.platform))
    if (await checkDesktopApp(named)) {
      return {
        installed: answered(
          { path: named, variable: cli.variable },
          { error: t('agent.program.desktopApp', { file: named }) },
        ),
        env: {},
      }
    }
    if (SCRIPT_EXT_RE.test(named)) {
      const resolved = await cli.resolve(
        named,
        ctx.platform,
        ctx.files,
        ctx.node?.nodePath ?? null,
        ctx.env,
      )
      if (resolved) {
        const env = { ...ctx.env, ...resolved.env }
        const runnerArgs = resolved.runnerArgs?.length ? resolved.runnerArgs : undefined
        const answer = resolved.runner
          ? await probeForCli(cli, ctx, resolved.runner, env, [
              ...(runnerArgs ?? []),
              resolved.path,
            ])
          : await probeForCli(cli, ctx, resolved.path, env)
        return {
          installed: answered({ path: resolved.path, variable: cli.variable }, answer),
          env: resolved.env,
          ...(resolved.runner ? { runner: resolved.runner } : {}),
          ...(runnerArgs ? { runnerArgs } : {}),
          ...(isCustomLauncher(answer) ? { customLauncher: true as const } : {}),
        }
      }
      if (ctx.platform === 'win32') {
        return {
          installed: {
            path: named,
            version: null,
            variable: cli.variable,
            problem: { kind: 'unsupported' },
          },
          env: {},
        }
      }
    }
    // A `.cmd` would need a shell to ask; the adapter still runs it as it likes.
    const answer = needsShell(named, ctx.platform)
      ? null
      : await probeForCli(cli, ctx, named, ctx.env)
    return {
      installed: answered({ path: named, variable: cli.variable }, answer),
      env: {},
      ...(isCustomLauncher(answer) ? { customLauncher: true as const } : {}),
    }
  }
  const chosen = ctx.binaryOverride
  if (chosen) {
    const found = await findCandidateFile(chosen, ctx)
    return found ? (await askCli(cli, found, ctx)).found : null
  }
  const seen = new Set<string>()
  const desktopApps: string[] = []
  let first: FoundCli | null = null
  for await (const found of candidates(cli, ctx)) {
    const key = ctx.platform === 'win32' ? found.toLowerCase() : found
    if (seen.has(key)) continue
    seen.add(key)
    const asked = await askCli(cli, found, ctx)
    if (asked.desktopApp) desktopApps.push(found)
    if (await usable(asked.found)) return asked.found
    first ??= asked.found
  }
  // 独立 CLI 均未命中时，再从被拦截的桌面应用二进制所在目录兜底推导自带 CLI（例如自定义路径的 ZCode Desktop）。
  if (cli.bundledFromDesktop) {
    for (const desktopFile of desktopApps) {
      const bundled = await cli.bundledFromDesktop(desktopFile, ctx.platform, ctx.files)
      if (!bundled) continue
      const key = ctx.platform === 'win32' ? bundled.toLowerCase() : bundled
      if (seen.has(key)) continue
      seen.add(key)
      const asked = await askCli(cli, bundled, ctx)
      if (await usable(asked.found)) return asked.found
    }
  }
  return first
}

/** The program found as the adapter would run it, asked its version. */
async function askCli(
  cli: AdapterCli,
  found: string,
  ctx: FindCliContext,
): Promise<{ found: FoundCli; desktopApp: boolean }> {
  const resolved = await cli.resolve(
    found,
    ctx.platform,
    ctx.files,
    ctx.node?.nodePath ?? null,
    ctx.env,
  )
  if (!resolved) {
    const problem: InstalledCliProblem =
      cli.requiresNativeWindowsBinary && needsShell(found, ctx.platform)
        ? { kind: 'unsupported', reason: 'windows-shim' }
        : { kind: 'unsupported' }
    return {
      found: {
        installed: { path: found, version: null, variable: null, problem },
        env: {},
      },
      desktopApp: false,
    }
  }
  const { runner } = resolved
  const runnerArgs = resolved.runnerArgs?.length ? resolved.runnerArgs : undefined
  if (!runner) {
    const checkDesktopApp =
      ctx.isDesktopApp ?? ((candidate: string) => isDesktopAppBinary(candidate, ctx.platform))
    if (await checkDesktopApp(resolved.path)) {
      return {
        found: {
          installed: answered(
            { path: resolved.path, variable: null },
            { error: t('agent.program.desktopApp', { file: resolved.path }) },
          ),
          env: resolved.env,
        },
        desktopApp: true,
      }
    }
  }
  const env = { ...ctx.env, ...resolved.env }
  const answer = runner
    ? await probeForCli(cli, ctx, runner, env, [...(runnerArgs ?? []), resolved.path])
    : await probeForCli(cli, ctx, resolved.path, env)
  return {
    found: {
      installed: answered({ path: resolved.path, variable: null }, answer),
      env: resolved.env,
      ...(runner ? { runner } : {}),
      ...(runnerArgs ? { runnerArgs } : {}),
      ...(isCustomLauncher(answer) ? { customLauncher: true as const } : {}),
    },
    desktopApp: false,
  }
}

/**
 * The user's CLI with why it cannot run: its own problem, or a version below `minimum`. `minimum` is
 * unknown (null or undefined) before the SDK that names it is installed, or when it names none.
 */
export function checkCli(found: InstalledCli, minimum: string | null | undefined): InstalledCli {
  if (found.problem || !found.version || minimum == null) return found
  if (compareVersions(found.version, minimum) < 0) {
    return { ...found, problem: { kind: 'too-old', minimum } }
  }
  return found
}
