// Google Antigravity（agy）Auto 模式的统一权限风险评估引擎与本会话授权记忆。
//
// 当会话处于 Auto 模式时，agy 底层保持 default 模式，所有写文件、命令执行、工作区外读写、
// 网页访问与 MCP 工具调用均经此引擎判定：
// - 日常研发可逆操作与只读查询自动放行（0ms，不打断用户）；
// - 敏感、高危与不可逆操作（删除文件/核心文件、修改 .env/凭据/.git/系统文件、
//   工作区外非临时目录写入、提权/强推/reset --hard/gh pr merge、破坏性 MCP 等）拦截并交由用户审批；
// - 用户在 agy 自己的 settings.json 中显式配置的 permissions.ask 规则始终优先，不被自动放行覆盖；
// - 针对 agy ACP 只返回 allow_once / reject_once 的限制，为非高危拦截补齐「本会话总是允许」选项。

import { statSync } from 'node:fs'
import { stat, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { Platform } from '@shared/platform'
import type { PermissionOption } from '@shared/thread'
import { realpathWithMissingTailSync } from '../canonical-path'
import {
  awkWrites,
  gitWrites,
  inspectSedScript,
  parseSedArgs,
  SAFE_PYTHON_MODULES,
  stepWrites,
  type Shell,
} from '../command-safety'
import { t } from '../i18n'
import { SERVICE_NAME } from '../service-name'
import { withoutEnvironmentReads } from './agy-inline-env'
import { ENV_ASSIGN, SAFE_ENV_VAR, withoutHarmlessAssignments } from './agy-shell-variables'
import {
  agyMcpOrigin,
  agyOwnKettuToolName,
  allowsKettuGatewayLookup,
  isAgyGatewayDescribeOnly,
  isAgyMcpAlwaysAllowed,
  isAgyMcpAutoAllowed,
  isAgyOwnKettuTool,
  namesKettuTool,
  type AgyAutoAllow,
  type AgyMcpIdentity,
  type AgyMcpOrigin,
} from './agy-tools'

/** 权限卡片风险等级：与前端 affectUI PermissionRequest 三档风险一致。 */
export type AgyRiskLevel = 'safe' | 'risky' | 'destructive'

/** 可供用户勾选的「本会话总是允许」授权范围（仅限非高危操作）。 */
export type AgySessionGrantScope =
  | { kind: 'mcp_tool'; tool: string; label: string }
  | { kind: 'write_dir'; dir: string; displayDir: string }
  | { kind: 'command_prefix'; prefix: readonly string[]; display: string }

/** Kettu 合成的「本会话总是允许」选项 ID（回传给 agy 时会映射回原 allow_once 选项）。 */
export const SESSION_ALLOW_OPTION_ID = 'kettu:allow-session'

/** Auto 权限引擎的单次判定结果。 */
export type AgyAutoDecision =
  | { action: 'allow'; source: 'always' | 'auto' | 'session_grant' }
  | {
      action: 'ask'
      risk: AgyRiskLevel
      /** 面向用户的拦截原因说明（显示在审批卡片上）。 */
      reason?: string
      /** 非高危请求附带的本会话允许范围；高危或删除类操作为 null。 */
      sessionGrant: AgySessionGrantScope | null
    }

/** 外部 MCP 工具的运行时元数据注解（来自 MCP tools/list）。 */
export interface McpToolHints {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

/** 评估单次 agy 权限请求所需的上下文。 */
export interface AgyEvalContext {
  readonly cwd: string | null
  /** The session's folder, set only while `cwd` follows a folder change inside a command. */
  readonly workspace?: string | null
  readonly autoMode: boolean
  readonly allowed: AgyAutoAllow | undefined
  readonly sessionGrants?: AgySessionGrants
  /** The MCP server the call belongs to, null when no single one; omitted when not resolved. */
  readonly mcp?: AgyMcpIdentity | null
  /** agy 自身 settings.json 中用户显式配置的 permissions.ask 规则列表。 */
  readonly userAskRules?: readonly AgyAskRule[]
  /** 外部 MCP 工具注解查询表（键为 agy 工具名 `mcp_<server>_<tool>`）。 */
  readonly mcpHints?: ReadonlyMap<string, McpToolHints>
  readonly platform?: Platform
  readonly shell?: Shell
  readonly homeDir?: string
  readonly tempDirs?: readonly string[]
  readonly agentHome?: string
  /** Non-default agy app_data_dir (e.g. 'antigravity' for imported IDE sessions). */
  readonly agyAppDataDir?: string
  /** The shell exports every variable it sets, as `sh -ac` does. */
  readonly exportsAssignments?: boolean
}

const OWN_PREFIX = `mcp_${SERVICE_NAME}_`
const TERMINAL_RUN_NAME = `${OWN_PREFIX}terminal_run`
const TERMINAL_INPUT_NAME = `${OWN_PREFIX}terminal_input`
const DELETE_ARTIFACT_NAME = `${OWN_PREFIX}delete_artifact`
const WRITE_ARTIFACT_DATA_NAME = `${OWN_PREFIX}write_artifact_data`
const COMPUTER_PREFIX = `${OWN_PREFIX}computer_`

const READ_TOOLS = new Set(['read_file', 'view_file', 'list_dir', 'find_by_name', 'grep_search'])
export const WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
])
const DELETE_TOOLS = new Set(['delete_file', 'remove_file'])
const WEB_READ_TOOLS = new Set(['search_web', 'read_url', 'read_url_content'])
const COMMAND_TOOLS = new Set(['run_command'])

/** 无论读写均受保护的高敏感目录段（出现在路径任意层级即视为敏感）。 */
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube'])

/** 受保护的凭据/私钥文件名（小写匹配）。 */
const SENSITIVE_FILENAMES = new Set([
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'authstore.enc',
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session',
  'antigravity-unified-session',
  'jetski-standalone-oauth-token',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials',
])

/** 受保护的私钥/证书扩展名。 */
const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'])

/** 允许放行的环境变量模板文件名（小写匹配）。 */
const SAFE_ENV_TEMPLATE =
  /^\.env\.(?:example|sample|template|dist|schema|defaults|placeholder|local\.example)$/i

/** 写入时额外保护的全局配置文件名（位于用户主目录下）。 */
const SENSITIVE_HOME_FILES = new Set([
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.gitconfig',
  '.bash_history',
  '.zsh_history',
])

/** 写入时保护的系统根目录前缀（POSIX 与 Windows）。 */
const SYSTEM_WRITE_ROOTS_POSIX = ['/etc', '/system', '/library', '/usr', '/bin', '/sbin', '/boot']
const SYSTEM_WRITE_ROOTS_WIN = ['c:/windows', 'c:/program files', 'c:/program files (x86)']

/** 删除/移走时视为「核心文件或目录」的项目关键路径名（小写匹配）。 */
const CORE_PROJECT_NAMES = new Set([
  '.git',
  '.github',
  '.gitignore',
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.toml',
  'cargo.lock',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'requirements.txt',
  'gemfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'tsconfig.json',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'makefile',
  'cmakelists.txt',
  'readme.md',
  'claude.md',
  'agents.md',
  'src',
  'app',
  'lib',
  'packages',
  'apps',
  'server',
  'client',
  'config',
  'docs',
])

/** 删除类命令名（一律拦截并标为 destructive）。 */
const DELETE_COMMANDS = new Set([
  'rm',
  'rmdir',
  'unlink',
  'shred',
  'srm',
  'trash',
  'rimraf',
  'del',
  'erase',
  'rd',
  'remove-item',
  'ri',
  'remove-itemproperty',
  'rp',
  'clear-content',
  'clc',
  'clear-item',
  'cli',
  'truncate',
])

/** 提权、磁盘格式化与系统关机类命令（一律 destructive）。 */
const PRIVILEGED_OR_SYSTEM_COMMANDS = new Set([
  'sudo',
  'su',
  'doas',
  'gsudo',
  'run0',
  'pkexec',
  'runas',
  'dd',
  'mkfs',
  'newfs',
  'format',
  'format-volume',
  'clear-disk',
  'remove-partition',
  'wipefs',
  'fdisk',
  'sfdisk',
  'parted',
  'diskutil',
  'diskpart',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'stop-computer',
  'restart-computer',
])

/** 权限属主修改与强杀进程命令（一律拦截）。 */
const SYSTEM_MUTATION_COMMANDS = new Set([
  'chmod',
  'chown',
  'chgrp',
  'chattr',
  'chflags',
  'setfacl',
  'icacls',
  'takeown',
  'kill',
  'killall',
  'pkill',
  'taskkill',
  'stop-process',
  'spps',
])

/** 不可判定或不透明执行命令（保守拦截）。 */
const OPAQUE_COMMANDS = new Set([
  'eval',
  'exec',
  'source',
  '.',
  'ssh',
  'scp',
  'sftp',
  'osascript',
  'crontab',
  'at',
  'chroot',
  'nsenter',
  'unshare',
  'invoke-expression',
  'iex',
  'invoke-command',
  'icm',
])

/** 透明包装器命令：解包后递归评估内层命令。 */
const WRAPPERS = new Set([
  'env',
  'command',
  'builtin',
  'nohup',
  'nice',
  'time',
  'timeout',
  'caffeinate',
  'stdbuf',
  'noglob',
  'nocorrect',
  'xargs',
])

const SHELL_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'pwsh',
  'powershell',
])
const SCRIPT_INTERPRETERS = new Set([
  'node',
  'nodejs',
  'tsx',
  'ts-node',
  'bun',
  'deno',
  'perl',
  'ruby',
  'php',
])
const PYTHON_CMD = /^(?:python|pypy)[\d.]*$|^py$/

/** 第三方 MCP 极高危破坏/不可逆词元（命中即标 destructive 且不提供本会话允许）。 */
const MCP_DESTRUCTIVE_TOKENS = new Set([
  'delete',
  'remove',
  'rm',
  'drop',
  'purge',
  'destroy',
  'wipe',
  'truncate',
  'erase',
  'shred',
  'uninstall',
  'kill',
  'terminate',
  'revoke',
  'reset',
  'force',
  'merge',
  'push',
  'publish',
  'unlist',
  'deploy',
])

/** 第三方 MCP 敏感外发/权限变更词元（命中标 risky，允许按单个工具勾选本会话允许）。 */
const MCP_SENSITIVE_TOKENS = new Set([
  'close',
  'archive',
  'retire',
  'share',
  'unshare',
  'transfer',
  'pay',
  'charge',
  'billing',
  'send',
  'email',
  'mail',
  'sms',
  'invite',
  'ban',
  'kick',
  'approve',
  'reject',
  'submit',
  'exec',
  'execute',
  'eval',
  'run',
  'mutate',
  'mutation',
])

/** 第三方 MCP 只读词元。 */
const MCP_READONLY_TOKENS = new Set([
  'get',
  'list',
  'read',
  'search',
  'find',
  'query',
  'lookup',
  'fetch',
  'show',
  'view',
  'describe',
  'inspect',
  'check',
  'verify',
  'validate',
  'count',
  'stats',
  'status',
  'whoami',
  'me',
  'info',
  'ping',
  'health',
  'extract',
  'preview',
  'diff',
  'log',
  'logs',
  'history',
  'timeline',
  'suggest',
  'ui',
])

/** 第三方 MCP 可逆研发协作动作词元（需同时不含任何破坏或敏感词元）。 */
const MCP_REVERSIBLE_TOKENS = new Set([
  'create',
  'add',
  'update',
  'save',
  'edit',
  'set',
  'mark',
  'resolve',
  'restore',
  'request',
  'fork',
  'reply',
  'comment',
  'label',
  'assign',
  'unassign',
  'reopen',
])

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
])

/** 文件读取类命令：需额外校验其文件参数是否命中敏感凭据路径。 */
const FILE_READ_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'bat',
  'base64',
  'xxd',
  'hexdump',
  'od',
  'strings',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'awk',
  'gawk',
  'mawk',
  'nawk',
  'sed',
  'jq',
  'yq',
  'diff',
  'cmp',
  'cp',
  'mv',
  'tar',
  'zip',
  'scp',
  'rsync',
])

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function toolName(update: acp.ToolCallUpdate): string | null {
  const name = (update as { name?: unknown }).name
  return typeof name === 'string' ? name : null
}

/** 规范化路径以便跨平台对比（统一正斜杠、展开 ~、在 macOS 上折叠 /private 前缀）。 */
export function normalizePath(
  rawPath: string,
  cwd: string | null,
  platform: Platform = process.platform as Platform,
  homeDir: string = os.homedir(),
): string {
  let target = rawPath.trim()
  if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) {
    target = homeDir + target.slice(1)
  }
  const p = platform === 'win32' ? path.win32 : path.posix
  const isAbs = platform === 'win32' ? /^[A-Za-z]:[/\\]|^\\\\/.test(target) : target.startsWith('/')
  let resolved = isAbs ? p.normalize(target) : cwd ? p.resolve(cwd, target) : p.normalize(target)
  resolved = resolved.replace(/\\/g, '/')
  // 去掉尾部多余斜杠（根目录 `/` 或 `C:/` 除外）。
  if (resolved.length > 1 && resolved.endsWith('/') && !/^[A-Za-z]:\/$/.test(resolved)) {
    resolved = resolved.replace(/\/+$/, '')
  }
  if (platform === 'darwin') {
    if (
      resolved === '/private/tmp' ||
      resolved.startsWith('/private/tmp/') ||
      resolved === '/private/var' ||
      resolved.startsWith('/private/var/') ||
      resolved === '/private/etc' ||
      resolved.startsWith('/private/etc/')
    ) {
      resolved = resolved.slice('/private'.length)
    }
  }
  return resolved
}

/** 生成用于前缀比较的规范键（macOS 与 Windows 不区分大小写）。 */
function compareKey(normalized: string, platform: Platform): string {
  return platform === 'linux' ? normalized : normalized.toLowerCase()
}

export function isInsideDir(
  normalizedPath: string,
  normalizedDir: string,
  platform: Platform,
): boolean {
  const target = compareKey(normalizedPath, platform)
  const dir = compareKey(normalizedDir, platform)
  if (target === dir) return true
  const prefix = dir.endsWith('/') ? dir : `${dir}/`
  return target.startsWith(prefix)
}

function pathSegments(normalized: string): string[] {
  return normalized.split('/').filter(Boolean)
}

function baseName(normalized: string): string {
  const segs = pathSegments(normalized)
  return segs.at(-1) ?? ''
}

function isEnvFile(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower === '.env') return true
  if (!lower.startsWith('.env.')) return false
  return !SAFE_ENV_TEMPLATE.test(lower)
}

/**
 * Canonicalizes `rawPath` relative to `cwd` by resolving symlinks via `realpathSync.native` with
 * a bounded ancestor walk for non-existent tail segments, then normalizing separators and macOS
 * `/private/{tmp,var,etc}` prefixes. Returns `null` on empty/relative paths without `cwd`,
 * dangling symlinks, symlink loops, or unresolvable filesystem errors so callers fail closed.
 */
export function canonicalizePathSync(
  rawPath: string,
  cwd: string | null,
  platform: Platform = process.platform as Platform,
  homeDir: string = os.homedir(),
): string | null {
  let target = rawPath.trim()
  if (target === '' || target.includes('\0')) return null
  if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) {
    target = homeDir + target.slice(1)
  }
  const isWin = platform === 'win32'
  if (isWin !== (process.platform === 'win32')) {
    return normalizePath(rawPath, cwd, platform, homeDir)
  }
  const isAbs = isWin ? /^[A-Za-z]:[/\\]|^\\\\/.test(target) : target.startsWith('/')
  let combined: string
  if (isAbs) {
    combined = target
  } else if (cwd && cwd.trim() !== '') {
    let base = cwd.trim()
    if (base === '~' || base.startsWith('~/') || base.startsWith('~\\')) {
      base = homeDir + base.slice(1)
    }
    const sep = isWin ? '\\' : '/'
    const cleanBase = base.endsWith('/') || base.endsWith('\\') ? base : `${base}${sep}`
    combined = `${cleanBase}${target}`
  } else {
    return null
  }
  const resolved = realpathWithMissingTailSync(combined, platform)
  if (resolved === null) return null
  return normalizePath(resolved, null, platform, homeDir)
}

function isSensitiveReadNormalized(
  norm: string,
  normCwd: string | null,
  platform: Platform,
): boolean {
  const lower = norm.toLowerCase()
  const segs = pathSegments(lower)
  const name = segs.at(-1) ?? ''

  if (segs.some((seg) => SENSITIVE_DIR_SEGMENTS.has(seg))) return true
  if (lower.includes('/.config/gcloud/') || lower.endsWith('/.config/gcloud')) return true
  if (lower.includes('/library/keychains/') || lower.endsWith('/library/keychains')) return true
  if (lower.includes('/.docker/config.json')) return true
  if (lower === '/etc/shadow' || lower === '/etc/master.passwd') return true
  if (SENSITIVE_FILENAMES.has(name)) return true
  for (const ext of SENSITIVE_EXTENSIONS) {
    if (name.endsWith(ext)) return true
  }
  // Browser cookies and credential databases.
  if (
    /(?:chrome|edge|brave|arc|safari|firefox|chromium)/i.test(lower) &&
    /(?:cookies|login data|web data|local state|key4\.db|logins\.json)$/i.test(name)
  ) {
    return true
  }
  // Global agent auth files.
  if (name === 'auth.json' && /(?:^|\/)\.(?:codex|claude|gemini|config)\//.test(lower)) {
    return true
  }
  // `.env` files outside the active workspace are always sensitive.
  if (isEnvFile(name)) {
    if (!normCwd || !isInsideDir(norm, normCwd, platform)) return true
  }
  return false
}

/** 判断路径是否属于高敏感凭据/私钥路径（读操作也须拦截）。 */
export function isSensitiveReadPath(
  rawPath: string,
  cwd: string | null,
  platform: Platform = process.platform as Platform,
  homeDir: string = os.homedir(),
  workspace: string | null = cwd,
): boolean {
  const norm = normalizePath(rawPath, cwd, platform, homeDir)
  const normCwd = workspace ? normalizePath(workspace, null, platform, homeDir) : null
  if (isSensitiveReadNormalized(norm, normCwd, platform)) return true
  const canonical = canonicalizePathSync(rawPath, cwd, platform, homeDir)
  if (canonical === null) return false
  const canonicalCwd = workspace ? canonicalizePathSync(workspace, null, platform, homeDir) : null
  return isSensitiveReadNormalized(canonical, canonicalCwd, platform)
}

function isSensitiveWriteNormalized(
  norm: string,
  normCwd: string | null,
  platform: Platform,
  normHome: string,
  normAgentHome?: string,
): { sensitive: boolean; label: string } {
  const lower = norm.toLowerCase()
  const segs = pathSegments(lower)
  const name = baseName(norm)
  const lowerName = name.toLowerCase()

  if (isEnvFile(lowerName)) return { sensitive: true, label: name }
  if (segs.includes('.git')) return { sensitive: true, label: '.git' }
  if (isSensitiveReadNormalized(norm, normCwd, platform)) {
    return { sensitive: true, label: name || norm }
  }

  // Top-level shell, git, and agent config files inside the user's home directory.
  if (isInsideDir(norm, normHome, platform)) {
    const rel = compareKey(norm, platform).slice(compareKey(normHome, platform).length + 1)
    if (SENSITIVE_HOME_FILES.has(rel)) return { sensitive: true, label: `~/${name}` }
    if (
      rel === '.gemini/antigravity-cli/settings.json' ||
      rel === '.gemini/settings.json' ||
      rel === '.gemini/config/hooks.json' ||
      rel === '.claude/settings.json' ||
      rel === '.codex/config.toml'
    ) {
      return { sensitive: true, label: `~/${rel}` }
    }
  }

  // Protect isolated Antigravity agent settings and hook files under `agentHome`.
  if (normAgentHome && isInsideDir(norm, normAgentHome, platform)) {
    const rel = compareKey(norm, platform).slice(compareKey(normAgentHome, platform).length + 1)
    if (
      rel === '.gemini/antigravity-cli/settings.json' ||
      rel === '.gemini/settings.json' ||
      rel === '.gemini/config/hooks.json'
    ) {
      return { sensitive: true, label: rel }
    }
  }

  // Protected system directories.
  const roots = platform === 'win32' ? SYSTEM_WRITE_ROOTS_WIN : SYSTEM_WRITE_ROOTS_POSIX
  for (const root of roots) {
    if (lower === root || lower.startsWith(`${root}/`)) {
      return { sensitive: true, label: norm }
    }
  }
  return { sensitive: false, label: name || norm }
}

/** 判断路径是否属于受保护的敏感写入目标（无论是否在工作区内均须拦截）。 */
export function isSensitiveWritePath(
  rawPath: string,
  cwd: string | null,
  platform: Platform = process.platform as Platform,
  homeDir: string = os.homedir(),
  agentHome?: string,
  workspace: string | null = cwd,
): { sensitive: boolean; label: string } {
  const norm = normalizePath(rawPath, cwd, platform, homeDir)
  const normCwd = workspace ? normalizePath(workspace, null, platform, homeDir) : null
  const normHome = normalizePath(homeDir, null, platform, homeDir)
  const normAgentHome = agentHome ? normalizePath(agentHome, null, platform, homeDir) : undefined
  const lexicalResult = isSensitiveWriteNormalized(norm, normCwd, platform, normHome, normAgentHome)
  if (lexicalResult.sensitive) return lexicalResult
  const canonical = canonicalizePathSync(rawPath, cwd, platform, homeDir)
  if (canonical === null) return lexicalResult
  const canonicalCwd = workspace ? canonicalizePathSync(workspace, null, platform, homeDir) : null
  const canonicalHome = canonicalizePathSync(homeDir, null, platform, homeDir) ?? normHome
  const canonicalAgentHome = agentHome
    ? (canonicalizePathSync(agentHome, null, platform, homeDir) ?? normAgentHome)
    : undefined
  const canonicalResult = isSensitiveWriteNormalized(
    canonical,
    canonicalCwd,
    platform,
    canonicalHome,
    canonicalAgentHome,
  )
  return canonicalResult.sensitive ? canonicalResult : lexicalResult
}

function isCoreProjectNormalized(
  norm: string,
  normCwd: string | null,
  normHome: string,
  platform: Platform,
): boolean {
  const lower = norm.toLowerCase()
  if (
    norm === '/' ||
    /^[A-Za-z]:\/?$/.test(norm) ||
    compareKey(norm, platform) === compareKey(normHome, platform) ||
    (normCwd !== null && compareKey(norm, platform) === compareKey(normCwd, platform))
  ) {
    return true
  }
  if (
    lower === '/applications' ||
    lower.startsWith('/applications/') ||
    lower === '/users' ||
    lower === '/system' ||
    lower.startsWith('/system/') ||
    lower === '/etc' ||
    lower.startsWith('/etc/')
  ) {
    return true
  }
  const name = baseName(norm).toLowerCase()
  if (isEnvFile(name) || CORE_PROJECT_NAMES.has(name)) return true
  if (pathSegments(lower).includes('.git')) return true
  return false
}

/** 判断目标路径是否为项目核心文件或关键目录（用于删除/移走操作的精准高危提示）。 */
export function isCoreProjectPath(
  rawPath: string,
  cwd: string | null,
  platform: Platform = process.platform as Platform,
  homeDir: string = os.homedir(),
  workspace: string | null = cwd,
): boolean {
  const norm = normalizePath(rawPath, cwd, platform, homeDir)
  const normHome = normalizePath(homeDir, null, platform, homeDir)
  const normCwd = workspace ? normalizePath(workspace, null, platform, homeDir) : null
  if (isCoreProjectNormalized(norm, normCwd, normHome, platform)) return true
  const canonical = canonicalizePathSync(rawPath, cwd, platform, homeDir)
  if (canonical === null) return false
  const canonicalHome = canonicalizePathSync(homeDir, null, platform, homeDir) ?? normHome
  const canonicalCwd = workspace ? canonicalizePathSync(workspace, null, platform, homeDir) : null
  return isCoreProjectNormalized(canonical, canonicalCwd, canonicalHome, platform)
}

function defaultRawTempRoots(platform: Platform): string[] {
  const raw = new Set<string>()
  if (platform !== 'win32') raw.add('/tmp')
  const sysTmp = os.tmpdir()
  if (sysTmp) raw.add(sysTmp)
  if (process.env.TMPDIR) raw.add(process.env.TMPDIR)
  if (platform === 'win32') {
    if (process.env.TEMP) raw.add(process.env.TEMP)
    if (process.env.TMP) raw.add(process.env.TMP)
  }
  return [...raw]
}

function canonicalTempRoots(
  platform: Platform,
  homeDir: string,
  tempDirs?: readonly string[],
): string[] {
  const rawRoots = tempDirs ? [...tempDirs] : defaultRawTempRoots(platform)
  const roots = new Set<string>()
  for (const dir of rawRoots) {
    const canonical = canonicalizePathSync(dir, null, platform, homeDir)
    if (canonical !== null) roots.add(canonical)
  }
  return [...roots]
}

function isInCanonicalTempDir(
  canonicalTarget: string,
  platform: Platform,
  homeDir: string,
  tempDirs?: readonly string[],
): boolean {
  return canonicalTempRoots(platform, homeDir, tempDirs).some((root) =>
    isInsideDir(canonicalTarget, root, platform),
  )
}

/** 判断路径是否落在系统临时目录内。 */
export function isInTempDir(
  rawPath: string,
  cwd: string | null,
  platform: Platform = process.platform as Platform,
  homeDir: string = os.homedir(),
  tempDirs?: readonly string[],
): boolean {
  const canonical = canonicalizePathSync(rawPath, cwd, platform, homeDir)
  if (canonical === null) return false
  return isInCanonicalTempDir(canonical, platform, homeDir, tempDirs)
}

/** The session's folder, which a folder change inside a command does not move. */
function workspaceOf(ctx: AgyEvalContext): string | null {
  return ctx.workspace === undefined ? ctx.cwd : ctx.workspace
}

/** 判断路径是否落在当前工作区、系统临时目录或 agy 自身 brain 目录内。 */
function isInSafeWriteArea(rawPath: string, ctx: AgyEvalContext): boolean {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const canonical = canonicalizePathSync(rawPath, ctx.cwd, platform, home)
  if (canonical === null) return false
  const workspace = workspaceOf(ctx)
  if (workspace) {
    const canonicalCwd = canonicalizePathSync(workspace, null, platform, home)
    if (canonicalCwd !== null && isInsideDir(canonical, canonicalCwd, platform)) return true
  }
  if (isInCanonicalTempDir(canonical, platform, home, ctx.tempDirs)) return true
  const brainRaw = path.join(
    ctx.agentHome ?? home,
    '.gemini',
    ctx.agyAppDataDir ?? 'antigravity-cli',
    'brain',
  )
  const canonicalBrain = canonicalizePathSync(brainRaw, null, platform, home)
  if (canonicalBrain !== null && isInsideDir(canonical, canonicalBrain, platform)) return true
  return false
}

// ---------------------------------------------------------------------------
// agy settings.json `permissions.ask` 规则读取与匹配
// ---------------------------------------------------------------------------

/** agy settings.json 中单条 `action(target)` 规则。 */
export interface AgyAskRule {
  readonly action: string
  readonly target: string
}

const RULE_SYNTAX = /^([a-z_]+)\((.*)\)$/s

/** 解析 agy 权限规则字符串（如 `command(git push)`、`write_file(src/)`、`mcp(github/*)`）。 */
export function parseAgyRule(raw: string): AgyAskRule | null {
  const match = RULE_SYNTAX.exec(raw.trim())
  if (!match) return null
  return { action: match[1]!, target: match[2]! }
}

/** 检查命令字符串是否命中 `command(...)` / `unsandboxed(...)` 规则。 */
function matchesCommandRule(command: string, target: string): boolean {
  const trimmed = command.trim()
  if (target === '*') return true
  if (target.startsWith('regex:')) {
    const pattern = target.slice('regex:'.length)
    try {
      return new RegExp(`^(?:${pattern})$`).test(trimmed)
    } catch {
      return false
    }
  }
  // 词前缀匹配（遵循 Antigravity CLI 权限文档）。
  return trimmed === target || trimmed.startsWith(`${target} `) || trimmed.startsWith(`${target}\t`)
}

/** 检查文件路径是否命中 `read_file(...)` / `write_file(...)` 规则。 */
function matchesPathRule(
  filePath: string,
  target: string,
  cwd: string | null,
  platform: Platform,
  homeDir: string,
): boolean {
  if (target === '*') return true
  const normFile = normalizePath(filePath, cwd, platform, homeDir)
  const normTarget = normalizePath(target, cwd, platform, homeDir)
  if (isInsideDir(normFile, normTarget, platform)) return true
  const canonicalFile = canonicalizePathSync(filePath, cwd, platform, homeDir)
  const canonicalTarget = canonicalizePathSync(target, cwd, platform, homeDir)
  if (canonicalFile !== null && canonicalTarget !== null) {
    return isInsideDir(canonicalFile, canonicalTarget, platform)
  }
  return false
}

/** 检查 MCP 工具名（`mcp_<server>_<tool>`）是否命中 `mcp(...)` 规则，优先使用解包后的精确 server/tool。 */
function matchesMcpRule(
  agyToolName: string,
  target: string,
  origin: AgyMcpOrigin | null = null,
): boolean {
  if (target === '*') return true
  if (origin) {
    if (target.endsWith('/*')) return origin.server === target.slice(0, -2)
    const slash = target.indexOf('/')
    if (slash > 0) {
      return origin.server === target.slice(0, slash) && origin.tool === target.slice(slash + 1)
    }
    return `${origin.server}_${origin.tool}` === target
  }
  if (!agyToolName.startsWith('mcp_')) return false
  const body = agyToolName.slice('mcp_'.length)
  if (target.endsWith('/*')) {
    const server = target.slice(0, -2)
    return body.startsWith(`${server}_`)
  }
  const slash = target.indexOf('/')
  if (slash > 0) {
    const server = target.slice(0, slash)
    const tool = target.slice(slash + 1)
    return body === `${server}_${tool}`
  }
  return body === target
}

/** 检查 URL 是否命中 `read_url(...)` / `execute_url(...)` 规则。 */
function matchesUrlRule(rawUrl: string, target: string): boolean {
  if (target === '*') return true
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    const pattern = target.toLowerCase()
    return host === pattern || host.endsWith(`.${pattern}`)
  } catch {
    return false
  }
}

/** 按文件 mtime 缓存读取 agy settings.json 中的 `permissions.ask` 规则列表。 */
export class AgyUserAskRules {
  private readonly cache = new Map<string, { mtimeMs: number; rules: AgyAskRule[] }>()

  async read(home?: string): Promise<readonly AgyAskRule[]> {
    const base = home ?? os.homedir()
    const file = path.join(base, '.gemini', 'antigravity-cli', 'settings.json')
    try {
      const info = await stat(file)
      const hit = this.cache.get(file)
      if (hit && hit.mtimeMs === info.mtimeMs) return hit.rules
      const raw = JSON.parse(await readFile(file, 'utf8')) as unknown
      const perms = record(record(raw)?.permissions)
      const ask = Array.isArray(perms?.ask) ? perms.ask : []
      const rules = ask
        .filter((item): item is string => typeof item === 'string')
        .map(parseAgyRule)
        .filter((rule): rule is AgyAskRule => rule !== null)
      this.cache.set(file, { mtimeMs: info.mtimeMs, rules })
      return rules
    } catch {
      this.cache.delete(file)
      return []
    }
  }
}

// ---------------------------------------------------------------------------
// 本会话总是允许记忆（AgySessionGrants）
// ---------------------------------------------------------------------------

/** 单个 agy 根会话（及其子智能体）内用户点击「本会话总是允许」记住的授权集合。 */
export class AgySessionGrants {
  private readonly mcpTools = new Set<string>()
  private readonly writeDirs = new Set<string>()
  private readonly commandPrefixes: (readonly string[])[] = []

  constructor(private readonly platform: Platform = process.platform as Platform) {}

  add(scope: AgySessionGrantScope): void {
    switch (scope.kind) {
      case 'mcp_tool':
        this.mcpTools.add(scope.tool)
        break
      case 'write_dir': {
        const canonical = canonicalizePathSync(scope.dir, null, this.platform)
        if (canonical !== null) {
          this.writeDirs.add(compareKey(canonical, this.platform))
        }
        break
      }
      case 'command_prefix':
        if (
          scope.prefix.length > 0 &&
          !this.commandPrefixes.some(
            (existing) =>
              existing.length === scope.prefix.length &&
              existing.every((word, i) => word === scope.prefix[i]),
          )
        ) {
          this.commandPrefixes.push([...scope.prefix])
        }
        break
    }
  }

  allowsMcp(tool: string): boolean {
    return this.mcpTools.has(tool)
  }

  allowsWrite(normalizedPath: string): boolean {
    const target = compareKey(normalizedPath, this.platform)
    for (const dir of this.writeDirs) {
      if (target === dir || target.startsWith(dir.endsWith('/') ? dir : `${dir}/`)) return true
    }
    return false
  }

  allowsCommandWords(words: readonly string[]): boolean {
    if (words.length === 0) return false
    return this.commandPrefixes.some(
      (prefix) => words.length >= prefix.length && prefix.every((word, i) => words[i] === word),
    )
  }
}

/**
 * Checks whether a shell command is eligible for a session `command_prefix` grant.
 * Rejects unparseable syntax, command substitutions, input/output redirections, and heredoc bodies
 * so a granted prefix cannot silently read sensitive files or write outside approved locations.
 * Options that force a write, write to a file or load code ask again whatever was granted.
 */
export function matchesCommandGrant(
  command: string,
  shell: Shell,
  grants: AgySessionGrants,
  options?: { readonly singleClauseOnly?: boolean },
): boolean {
  const parsed = parseShellCommand(command, shell)
  if (
    parsed.unparseable ||
    parsed.hasHiddenExpansion ||
    parsed.clauses.length === 0 ||
    parsed.substitutions.length > 0
  ) {
    return false
  }
  if (options?.singleClauseOnly && parsed.clauses.length !== 1) {
    return false
  }
  return parsed.clauses.every(
    (clause) =>
      clause.words.length > 0 &&
      clause.writeRedirects.length === 0 &&
      clause.readRedirects.length === 0 &&
      clause.heredocBody === null &&
      grants.allowsCommandWords(clause.words) &&
      !stepWrites(clause.words),
  )
}

/** 构造在权限卡片上显示的「本会话总是允许」选项。 */
export function buildSessionGrantOption(scope: AgySessionGrantScope): PermissionOption {
  switch (scope.kind) {
    case 'mcp_tool':
      return {
        id: SESSION_ALLOW_OPTION_ID,
        name: t('antigravity.auto.allowSessionMcp', { tool: scope.label }),
        kind: 'allow_always',
      }
    case 'write_dir':
      return {
        id: SESSION_ALLOW_OPTION_ID,
        name: t('antigravity.auto.allowSessionDir', { dir: scope.displayDir }),
        kind: 'allow_always',
      }
    case 'command_prefix':
      return {
        id: SESSION_ALLOW_OPTION_ID,
        name: t('antigravity.auto.allowSessionCommand', { command: scope.display }),
        kind: 'allow_always',
      }
  }
}

// ---------------------------------------------------------------------------
// 增强型 Shell 词法拆解与命令风险评估
// ---------------------------------------------------------------------------

type ClauseOperator = '&&' | '||' | ';' | '&' | '|'

export interface ParsedClause {
  words: string[]
  /** 文件写入重定向目标（已排除 /dev/null 和 fd 重定向）。 */
  writeRedirects: string[]
  /** 文件输入重定向目标。 */
  readRedirects: string[]
  /** heredoc 正文内容（用于检查 python3 - <<'EOF' 等）。 */
  heredocBody: string | null
  /** 该子句与前一个子句之间是否通过管道连接。 */
  pipedFromPrev: boolean
  /** The operator before this clause; a newline counts as `;`. */
  operator: ClauseOperator
  /** A word looks like an assignment, but its quotes make it an ordinary word. */
  quotedAssignment?: boolean
}

export interface ParsedCommand {
  clauses: ParsedClause[]
  /** 命令替换 `$(...)` 或反引号内部的子命令文本。 */
  substitutions: string[]
  /** 无法安全解析的语法（未闭合引号、未知重定向、函数定义等）。 */
  unparseable: boolean
  /** Command or side-effecting parameter expansion hidden inside `$((...))` or an unquoted heredoc. */
  hasHiddenExpansion?: boolean
}

/**
 * 解析一条 shell 命令行：
 * - 拆分 `&&`、`||`、`;`、`|`、`&` 与非引号内换行；
 * - 识别并剥离无害重定向（`2>/dev/null`、`2>&1`、`>/dev/null` 等），单独提取文件读写重定向；
 * - 收集 `$(...)` 与反引号子命令供递归风险检查；
 * - 提取 heredoc 正文。
 */
export function parseShellCommand(command: string, shell: Shell = 'posix'): ParsedCommand {
  const clauses: ParsedClause[] = []
  const substitutions: string[] = []
  let hasHiddenExpansion = false
  let words: string[] = []
  let writeRedirects: string[] = []
  let readRedirects: string[] = []
  interface PendingHeredoc {
    clauseIndex: number
    delimiter: string
    quoted: boolean
    stripTabs: boolean
  }
  const pendingHeredocs: PendingHeredoc[] = []
  let pendingHeredocStripTabs = false
  let heredocBody: string | null = null
  let word: string | null = null
  let wordQuoted = false
  // The word had its first `=` before any quote.
  let wordAssigns = false
  let quotedAssignment = false
  let pipedFromPrev = false
  let operator: ClauseOperator = ';'
  let pendingRedirect: 'read' | 'write' | 'heredoc' | null = null

  const unparseableResult = (): ParsedCommand => ({
    clauses,
    substitutions,
    unparseable: true,
    hasHiddenExpansion,
  })

  const pushWord = (text: string, quoted: boolean): void => {
    if (pendingRedirect === 'write') {
      const discarded =
        text === '/dev/null' || (shell === 'powershell' && !quoted && /^\$null$/i.test(text))
      if (!discarded && !/^&[12]$/.test(text)) writeRedirects.push(text)
      pendingRedirect = null
    } else if (pendingRedirect === 'read') {
      if (text !== '/dev/null') readRedirects.push(text)
      pendingRedirect = null
    } else if (pendingRedirect === 'heredoc') {
      pendingHeredocs.push({
        clauseIndex: clauses.length,
        delimiter: text,
        quoted,
        stripTabs: pendingHeredocStripTabs,
      })
      pendingHeredocStripTabs = false
      pendingRedirect = null
    } else {
      words.push(text)
    }
  }

  const endWord = (): void => {
    if (word !== null) {
      if (!wordAssigns && ENV_ASSIGN.test(word)) quotedAssignment = true
      pushWord(word, wordQuoted)
      word = null
      wordQuoted = false
      wordAssigns = false
    }
  }

  const endClause = (nextOperator: ClauseOperator): boolean => {
    endWord()
    if (pendingRedirect !== null) return false
    if (words.length > 0 || writeRedirects.length > 0 || readRedirects.length > 0) {
      clauses.push({
        words,
        writeRedirects,
        readRedirects,
        heredocBody,
        pipedFromPrev,
        operator,
        ...(quotedAssignment ? { quotedAssignment } : {}),
      })
      quotedAssignment = false
      operator = nextOperator
      words = []
      writeRedirects = []
      readRedirects = []
      heredocBody = null
    } else if (nextOperator !== ';') {
      // A line break after an operator continues the list, so it keeps that operator.
      operator = nextOperator
    }
    pipedFromPrev = nextOperator === '|'
    return true
  }

  // Parse backtick command substitution starting right after the opening backtick.
  const readBacktickIn = (src: string, start: number): number => {
    let k = start
    let inner = ''
    while (k < src.length) {
      const ch = src[k]!
      if (ch === '\\' && shell === 'posix' && k + 1 < src.length) {
        const nextCh = src[k + 1]!
        if (nextCh === '$' || nextCh === '`' || nextCh === '\\') {
          inner += nextCh
          k += 2
          continue
        }
      }
      if (ch === '`') {
        substitutions.push(inner)
        return k
      }
      inner += ch
      k++
    }
    return -1
  }

  // Parse command substitution $(...) starting right after `$(`; returns closing `)` index or -1.
  const readDollarParenIn = (src: string, start: number): number => {
    let depth = 1
    let k = start
    while (k < src.length && depth > 0) {
      const ch = src[k]!
      if (ch === "'") {
        const close = src.indexOf("'", k + 1)
        if (close === -1) return -1
        k = close + 1
        continue
      }
      if (ch === '"') {
        k++
        while (k < src.length && src[k] !== '"') {
          if (src[k] === '\\' && shell === 'posix') k += 2
          else k++
        }
        if (k >= src.length) return -1
        k++
        continue
      }
      if (ch === '`') {
        k++
        while (k < src.length && src[k] !== '`') {
          if (src[k] === '\\' && shell === 'posix') k += 2
          else k++
        }
        if (k >= src.length) return -1
        k++
        continue
      }
      if (ch === '\\' && shell === 'posix') {
        k += 2
        continue
      }
      if (ch === '(') depth++
      else if (ch === ')') depth--
      k++
    }
    if (depth !== 0) return -1
    substitutions.push(src.slice(start, k - 1))
    return k - 1
  }

  // Parse double-quoted string starting right after the opening `"`.
  const readDoubleQuotedIn = (
    src: string,
    start: number,
  ): {
    end: number
    text: string
    hasAnyCommandSub: boolean
    hasArithCommandSub: boolean
  } | null => {
    let text = ''
    let hasAnyCommandSub = false
    let hasArithCommandSub = false
    let j = start
    while (j < src.length && src[j] !== '"') {
      const d = src[j]!
      const dn = src[j + 1]
      if (d === '\\' && shell === 'posix' && dn !== undefined) {
        text += dn
        j += 2
      } else if (d === '$' && dn === '(') {
        if (src[j + 2] === '(') {
          const arith = readArithmeticIn(src, j + 3)
          if (arith === null) return null
          if (arith.hasCommandSub) {
            hasAnyCommandSub = true
            hasArithCommandSub = true
          }
          text += src.slice(j, arith.end + 1)
          j = arith.end + 1
        } else {
          const close = readDollarParenIn(src, j + 2)
          if (close === -1) return null
          hasAnyCommandSub = true
          text += src.slice(j, close + 1)
          j = close + 1
        }
      } else if (d === '`') {
        const close = readBacktickIn(src, j + 1)
        if (close === -1) return null
        hasAnyCommandSub = true
        text += src.slice(j, close + 1)
        j = close + 1
      } else {
        text += d
        j++
      }
    }
    if (j >= src.length) return null
    return { end: j, text, hasAnyCommandSub, hasArithCommandSub }
  }

  // Parse arithmetic expansion $((...)) starting right after `$((`, scanning nested `$(...)`,
  // backticks, nested `$((...))`, and rejecting `$((cmd); ...)` subshell ambiguity.
  const readArithmeticIn = (
    src: string,
    start: number,
  ): { end: number; hasCommandSub: boolean } | null => {
    let parenDepth = 0
    let hasCommandSub = false
    let k = start
    while (k < src.length) {
      const ch = src[k]!
      const nextCh = src[k + 1]
      if (ch === '\\' && shell === 'posix') {
        if (nextCh === undefined) return null
        k += 2
        continue
      }
      if (ch === "'") {
        const close = src.indexOf("'", k + 1)
        if (close === -1) return null
        k = close + 1
        continue
      }
      if (ch === '"') {
        const dq = readDoubleQuotedIn(src, k + 1)
        if (dq === null) return null
        if (dq.hasAnyCommandSub) hasCommandSub = true
        k = dq.end + 1
        continue
      }
      if (ch === '$' && nextCh === '(') {
        if (src[k + 2] === '(') {
          const nested = readArithmeticIn(src, k + 3)
          if (nested === null) return null
          if (nested.hasCommandSub) hasCommandSub = true
          k = nested.end + 1
          continue
        }
        const close = readDollarParenIn(src, k + 2)
        if (close === -1) return null
        hasCommandSub = true
        k = close + 1
        continue
      }
      if (ch === '`') {
        const close = readBacktickIn(src, k + 1)
        if (close === -1) return null
        hasCommandSub = true
        k = close + 1
        continue
      }
      if (ch === '(') {
        parenDepth++
        k++
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) {
          if (nextCh === ')') return { end: k + 1, hasCommandSub }
          return null
        }
        parenDepth--
        k++
        continue
      }
      k++
    }
    return null
  }

  // Scan an unquoted heredoc body for command, arithmetic, and active parameter expansions.
  // Quotes inside an unquoted heredoc are literal and do not suppress shell expansion.
  const scanUnquotedHeredocBody = (body: string): boolean => {
    let k = 0
    while (k < body.length) {
      const ch = body[k]!
      const nextCh = body[k + 1]
      if (ch === '\\' && shell === 'posix' && nextCh !== undefined) {
        if (nextCh === '$' || nextCh === '`' || nextCh === '\\' || nextCh === '\n') {
          k += 2
          continue
        }
      }
      if (ch === '$' && nextCh === '(') {
        if (body[k + 2] === '(') {
          const arith = readArithmeticIn(body, k + 3)
          if (arith === null) return false
          if (arith.hasCommandSub) hasHiddenExpansion = true
          k = arith.end + 1
          continue
        }
        const close = readDollarParenIn(body, k + 2)
        if (close === -1) return false
        hasHiddenExpansion = true
        k = close + 1
        continue
      }
      if (ch === '`') {
        const close = readBacktickIn(body, k + 1)
        if (close === -1) return false
        hasHiddenExpansion = true
        k = close + 1
        continue
      }
      if (ch === '$' && nextCh === '{') {
        let braceDepth = 1
        k += 2
        while (k < body.length && braceDepth > 0) {
          const bc = body[k]!
          const bn = body[k + 1]
          if (bc === '\\' && shell === 'posix' && bn !== undefined) {
            k += 2
            continue
          }
          if (bc === '$' && bn === '(') {
            if (body[k + 2] === '(') {
              const arith = readArithmeticIn(body, k + 3)
              if (arith === null) return false
              if (arith.hasCommandSub) hasHiddenExpansion = true
              k = arith.end + 1
              continue
            }
            const close = readDollarParenIn(body, k + 2)
            if (close === -1) return false
            hasHiddenExpansion = true
            k = close + 1
            continue
          }
          if (bc === '`') {
            const close = readBacktickIn(body, k + 1)
            if (close === -1) return false
            hasHiddenExpansion = true
            k = close + 1
            continue
          }
          if (bc === '@' || bc === '[' || bc === '=') {
            hasHiddenExpansion = true
          }
          if (bc === '{') braceDepth++
          else if (bc === '}') braceDepth--
          k++
        }
        if (braceDepth !== 0) return false
        continue
      }
      k++
    }
    return true
  }

  let i = 0
  while (i < command.length) {
    const c = command[i]!
    const next = command[i + 1]

    // At end of line, consume any queued heredocs in declaration order.
    if (c === '\n') {
      if (!endClause(';')) return unparseableResult()
      i++
      while (pendingHeredocs.length > 0) {
        const heredoc = pendingHeredocs.shift()!
        const bodyLines: string[] = []
        let closed = false
        while (i < command.length) {
          const nl = command.indexOf('\n', i)
          const line = nl === -1 ? command.slice(i) : command.slice(i, nl)
          i = nl === -1 ? command.length : nl + 1
          const rawLine = line.endsWith('\r') ? line.slice(0, -1) : line
          const matched = heredoc.stripTabs
            ? rawLine.replace(/^\t+/, '') === heredoc.delimiter
            : rawLine === heredoc.delimiter
          if (matched) {
            closed = true
            break
          }
          bodyLines.push(rawLine)
        }
        if (!closed) return unparseableResult()
        const bodyText = bodyLines.join('\n')
        if (!heredoc.quoted && !scanUnquotedHeredocBody(bodyText)) {
          return unparseableResult()
        }
        const targetClause = clauses[heredoc.clauseIndex]
        if (targetClause) {
          targetClause.heredocBody =
            targetClause.heredocBody === null
              ? bodyText
              : `${targetClause.heredocBody}\n${bodyText}`
        }
      }
      continue
    }

    if (c === '\r') {
      i++
      continue
    }

    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }

    // 注释：词首 # 忽略到行尾。
    if (c === '#' && word === null) {
      const nl = command.indexOf('\n', i)
      i = nl === -1 ? command.length : nl
      continue
    }

    // 单引号字面量。
    if (c === "'") {
      const close = command.indexOf("'", i + 1)
      if (close === -1) return unparseableResult()
      word = (word ?? '') + command.slice(i + 1, close)
      wordQuoted = true
      i = close + 1
      continue
    }

    // 双引号字符串（提取其中的 $(...)、$((...)) 内嵌替换与反引号）。
    if (c === '"') {
      const dq = readDoubleQuotedIn(command, i + 1)
      if (dq === null) return unparseableResult()
      if (dq.hasArithCommandSub) hasHiddenExpansion = true
      word = (word ?? '') + dq.text
      wordQuoted = true
      i = dq.end + 1
      continue
    }

    // 反斜杠转义（POSIX）。
    if (c === '\\' && shell === 'posix') {
      if (next === '\n') {
        // 续行符。
        i += 2
        continue
      }
      if (next === undefined) return unparseableResult()
      word = (word ?? '') + next
      wordQuoted = true
      i += 2
      continue
    }

    // 裸命令替换 $(...) 或算术 $((...))。
    if (c === '$' && next === '(') {
      if (command[i + 2] === '(') {
        const arith = readArithmeticIn(command, i + 3)
        if (arith === null) return unparseableResult()
        if (arith.hasCommandSub) hasHiddenExpansion = true
        word = (word ?? '') + command.slice(i, arith.end + 1)
        i = arith.end + 1
        continue
      }
      const close = readDollarParenIn(command, i + 2)
      if (close === -1) return unparseableResult()
      word = (word ?? '') + command.slice(i, close + 1)
      i = close + 1
      continue
    }

    // 裸反引号命令替换。
    if (c === '`') {
      const close = readBacktickIn(command, i + 1)
      if (close === -1) return unparseableResult()
      word = (word ?? '') + command.slice(i, close + 1)
      i = close + 1
      continue
    }

    // Redirections and process substitutions (`<`, `>`, `<(...)`, `>(...)`) anywhere outside quotes.
    if (c === '>' || c === '<') {
      // Process substitution `<(...)` / `>(...)` anywhere outside quotes fails closed.
      if (next === '(') return unparseableResult()
      // Read-write `<>` and input fd duplication `<&` fail closed.
      if (c === '<' && (next === '>' || next === '&')) return unparseableResult()

      let fd: string | null = null
      if (pendingRedirect === null && word !== null && !wordQuoted && /^\d+$/.test(word)) {
        fd = word
        word = null
      } else {
        if (pendingRedirect !== null && word === null) return unparseableResult()
        endWord()
      }

      if (c === '>' && next === '&') {
        const targetFd = command[i + 2]
        const afterTarget = command[i + 3]
        const atBoundary = afterTarget === undefined || /[\s;&|)\n\r]/.test(afterTarget)
        if (
          (fd === null || fd === '1' || fd === '2') &&
          (targetFd === '1' || targetFd === '2' || targetFd === '-') &&
          atBoundary
        ) {
          i += 3
          continue
        }
        if (fd !== null) return unparseableResult()
        pendingRedirect = 'write'
        i += 2
        continue
      }
      if (c === '>') {
        if (next === '>' || next === '|') i += 2
        else i += 1
        pendingRedirect = 'write'
        continue
      }
      if (fd !== null && fd !== '0') return unparseableResult()
      if (next === '<') {
        if (command[i + 2] === '<') {
          i += 3
          pendingRedirect = 'read'
          continue
        }
        pendingHeredocStripTabs = command[i + 2] === '-'
        i += pendingHeredocStripTabs ? 3 : 2
        pendingRedirect = 'heredoc'
        continue
      }
      pendingRedirect = 'read'
      i += 1
      continue
    }

    // &>/file 或 &>>/file 重定向。
    if (c === '&' && next === '>') {
      if (pendingRedirect !== null && word === null) return unparseableResult()
      endWord()
      i += command[i + 2] === '>' ? 3 : 2
      pendingRedirect = 'write'
      continue
    }

    // 分隔符 &&、||、;、|、&。
    if (c === '&' || c === '|' || c === ';') {
      if (c === '&' && next === '&') {
        if (!endClause('&&')) return unparseableResult()
        i += 2
        continue
      }
      if (c === '&') {
        // 单个 & 后台执行。
        if (!endClause('&')) return unparseableResult()
        i += 1
        continue
      }
      if (c === '|' && next === '|') {
        if (!endClause('||')) return unparseableResult()
        i += 2
        continue
      }
      if (c === '|' && next === '&') {
        if (!endClause('|')) return unparseableResult()
        i += 2
        continue
      }
      if (c === '|') {
        if (!endClause('|')) return unparseableResult()
        i += 1
        continue
      }
      if (c === ';') {
        if (next === ';') return unparseableResult()
        if (!endClause(';')) return unparseableResult()
        i += 1
        continue
      }
    }

    // 子 shell / 代码块分组 / 函数定义（() { ... }）：保守标记不可安全解析。
    if ((c === '(' || c === ')' || c === '{' || c === '}') && word === null) {
      return unparseableResult()
    }
    if (c === '(' && next === ')') {
      // 函数定义 foo()。
      return unparseableResult()
    }

    if (c === '=' && !wordQuoted) wordAssigns = true
    word = (word ?? '') + c
    i++
  }

  if (!endClause(';') || pendingHeredocs.length > 0) {
    return unparseableResult()
  }
  return { clauses, substitutions, unparseable: false, hasHiddenExpansion }
}

/** 提取可执行程序的基础名（小写，去掉路径与 Windows 脚本后缀）。 */
function commandBaseName(word: string): string {
  const base = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/, '')
}

/** 命令评估的内部结果。 */
interface CommandVerdict {
  safe: boolean
  risk: AgyRiskLevel
  reason?: string
  /** 可用于合成「本会话总是允许」的安全命令前缀（高危操作为 null）。 */
  grantPrefix?: readonly string[] | null
}

const SAFE_VERDICT: CommandVerdict = { safe: true, risk: 'safe' }

function riskPriority(risk: AgyRiskLevel): number {
  return risk === 'destructive' ? 2 : risk === 'risky' ? 1 : 0
}

/** 合并多个子句判定结果，保留最高风险等级。 */
function worseVerdict(a: CommandVerdict, b: CommandVerdict): CommandVerdict {
  if (a.safe) return b
  if (b.safe) return a
  if (riskPriority(b.risk) > riskPriority(a.risk)) return b
  // 两者都需拦截时若有一个禁止本会话允许，合并后也禁止本会话允许。
  if (a.grantPrefix === null || b.grantPrefix === null) {
    return { ...a, grantPrefix: null }
  }
  return a
}

/** Unwraps `xargs` options, failing closed on replacement/arg-file/unknown flags and flagging long value options conservatively. */
function unwrapXargs(
  args: readonly string[],
): { readonly inner: readonly string[]; readonly conservative: boolean } | null {
  let i = 0
  let conservative = false
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') return { inner: args.slice(i + 1), conservative }
    if (!arg.startsWith('-') || arg === '-') break
    if (arg.startsWith('--')) {
      const name = arg.replace(/=.*$/, '')
      if (
        [
          '--null',
          '--no-run-if-empty',
          '--verbose',
          '--interactive',
          '--exit',
          '--open-tty',
        ].includes(arg)
      ) {
        i++
      } else if (['--max-args', '--max-procs', '--max-chars', '--delimiter'].includes(name)) {
        conservative = true
        const skip = name === arg ? 2 : 1
        if (i + skip > args.length) return null
        i += skip
      } else if (['--eof', '--max-lines'].includes(name)) {
        conservative = true
        i++
      } else {
        return null
      }
      continue
    }
    let skip = 1
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]!
      if ('0rtpxo'.includes(flag)) continue
      if ('nPLsdE'.includes(flag)) {
        if (j === arg.length - 1) skip = 2
        break
      }
      if ('el'.includes(flag)) break
      return null
    }
    if (i + skip > args.length) return null
    i += skip
  }
  return { inner: args.slice(i), conservative }
}

/** 解包常见命令包装器（env / timeout / nice / nohup / xargs 等）。 */
function unwrapWrapper(head: string, args: readonly string[]): readonly string[] | null {
  let i = 0
  if (head === 'env') {
    while (i < args.length) {
      const arg = args[i]!
      if (['-i', '-', '--ignore-environment', '-0', '--null'].includes(arg)) {
        i++
      } else if (arg === '-u' || arg === '--unset') {
        i += 2
      } else if (/^(?:-u|--unset=)./.test(arg)) {
        i++
      } else if (ENV_ASSIGN.test(arg)) {
        const name = ENV_ASSIGN.exec(arg)![1]!
        if (!SAFE_ENV_VAR.test(name)) return null
        i++
      } else {
        break
      }
    }
  } else if (head === 'timeout') {
    while (i < args.length) {
      const arg = args[i]!
      if (['--preserve-status', '--foreground', '-v', '--verbose'].includes(arg)) i++
      else if (['-s', '--signal', '-k', '--kill-after'].includes(arg)) i += 2
      else if (/^(?:-[sk].|--(?:signal|kill-after)=)/.test(arg)) i++
      else break
    }
    if (!/^\d+(?:\.\d+)?[smhd]?$/.test(args[i] ?? '')) return null
    i++
  } else if (head === 'nice') {
    while (i < args.length) {
      const arg = args[i]!
      if (arg === '-n' || arg === '--adjustment') i += 2
      else if (/^(?:-n-?\d+|--adjustment=-?\d+|-\d+)$/.test(arg)) i++
      else break
    }
  } else if (head === 'time' || head === 'command') {
    while (args[i] === '-p') i++
  } else if (head === 'xargs') {
    const unwrapped = unwrapXargs(args)
    return unwrapped ? unwrapped.inner : null
  }
  if (args[i] === '--') i++
  return args.slice(i)
}

/** Expands a leading `$HOME`, `$PWD` or `$TMPDIR`; null when another expansion leads the path. */
function expandLeadingVariable(raw: string, ctx: AgyEvalContext): string | null {
  const match = /^\$(?:\{(HOME|PWD|TMPDIR)\}|(HOME|PWD|TMPDIR)(?![A-Za-z0-9_]))/.exec(raw)
  if (!match) return /^[$`]/.test(raw) ? null : raw
  const name = match[1] ?? match[2]
  const base =
    name === 'HOME'
      ? (ctx.homeDir ?? os.homedir())
      : name === 'PWD'
        ? ctx.cwd
        : (ctx.tempDirs?.[0] ?? os.tmpdir())
  return base ? base + raw.slice(match[0].length) : null
}

/** More folders than this in one command is not worth following: the user decides. */
const MAX_TRACKED_FOLDERS = 6

const FOLDER_COMMANDS = new Map<string, 'cd' | 'pushd' | 'popd'>([
  ['cd', 'cd'],
  ['chdir', 'cd'],
  ['pushd', 'pushd'],
  ['popd', 'popd'],
])
const POWERSHELL_FOLDER_COMMANDS = new Map<string, 'cd' | 'pushd' | 'popd'>([
  ...FOLDER_COMMANDS,
  ['sl', 'cd'],
  ['set-location', 'cd'],
  ['push-location', 'pushd'],
  ['pop-location', 'popd'],
])
/** Prefixes that run a builtin in the shell itself, so its folder change lasts. */
const IN_SHELL_PREFIXES = new Set(['builtin', 'command', 'noglob', 'nocorrect', 'time'])

/** The folder change a clause makes, or null when it makes none. */
function folderChangeOf(
  rawWords: readonly string[],
  shell: Shell,
): { kind: 'cd' | 'pushd' | 'popd'; args: readonly string[]; negated: boolean } | null {
  let words = rawWords
  let negated = false
  for (;;) {
    const first = words[0]
    if (first === undefined) return null
    if (first === '!') {
      negated = true
      words = words.slice(1)
    } else if (ENV_ASSIGN.test(first)) {
      words = words.slice(1)
    } else if (IN_SHELL_PREFIXES.has(first)) {
      const inner = unwrapWrapper(first, words.slice(1))
      if (!inner) return null
      words = inner
    } else {
      const kind =
        shell === 'posix'
          ? FOLDER_COMMANDS.get(first)
          : POWERSHELL_FOLDER_COMMANDS.get(first.toLowerCase())
      return kind ? { kind, args: words.slice(1), negated } : null
    }
  }
}

/** The folder a `cd` or `pushd` names, seen from `ctx`; null when it cannot be known. */
function folderTarget(
  kind: 'cd' | 'pushd',
  args: readonly string[],
  ctx: AgyEvalContext,
  shell: Shell,
): string | null {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const isOption = (arg: string): boolean =>
    shell === 'posix'
      ? /^-[LPe@qs]+$/.test(arg)
      : /^-(?:literal)?path$/i.test(arg) || (platform === 'win32' && /^\/d$/i.test(arg))
  let rest = args
  let physical = false
  while (rest.length > 0 && isOption(rest[0]!)) {
    if (shell === 'posix' && rest[0]!.includes('P')) physical = true
    rest = rest.slice(1)
  }
  if (rest[0] === '--') rest = rest.slice(1)
  if (rest.length === 0) return kind === 'cd' ? normalizePath(home, null, platform, home) : null
  if (rest.length > 1) return null
  const raw = expandLeadingVariable(rest[0]!, ctx)
  if (
    raw === null ||
    raw.trim() === '' ||
    /[$`*?[\]{}]/.test(raw) ||
    /^[-+]|^~[^/\\]|^[A-Za-z]:$/.test(raw)
  ) {
    return null
  }
  const canonical = canonicalizePathSync(raw, ctx.cwd, platform, home)
  // A shell keeps the links in its path unless asked for the physical folder.
  return canonical === null || physical ? canonical : normalizePath(raw, ctx.cwd, platform, home)
}

function isExistingFolder(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * Follows `cd`, `pushd` and `popd` through a command list and gives, for each clause, every folder
 * it may run in. A folder change can fail, be skipped or stay inside a pipeline or a background
 * job, so a clause may have more than one; each is judged and the worst verdict stands.
 */
function trackFolders(
  clauses: readonly ParsedClause[],
  ctx: AgyEvalContext,
  shell: Shell,
): { runs: AgyEvalContext[][]; visited: AgyEvalContext[]; undetermined: boolean } {
  type Folders = ReadonlySet<AgyEvalContext>
  const known = new Map<string | null, AgyEvalContext>([[ctx.cwd, ctx]])
  const at = (dir: string): AgyEvalContext => {
    let entry = known.get(dir)
    if (!entry) {
      entry = { ...ctx, cwd: dir, workspace: workspaceOf(ctx) }
      known.set(dir, entry)
    }
    return entry
  }
  const union = (...sets: Folders[]): Folders => new Set(sets.flatMap((set) => [...set]))

  const none: Folders = new Set()
  let undetermined = false
  let listStart: Folders = new Set([ctx])
  // Where the shell is if everything so far succeeded, and where it may be after a failure.
  let current: Folders = listStart
  let failed: Folders = none
  // `cd -` and `popd` return to a folder of this command only after a change that surely worked.
  let changed = false
  let pushed = 0

  const runs = clauses.map((clause, index) => {
    const before = current
    if (clause.operator === ';' || clause.operator === '&') {
      current = union(current, failed, clause.operator === '&' ? listStart : none)
      if (clause.operator === '&') {
        // The list before ran in a background shell, so its changes prove nothing here.
        changed = false
        pushed = 0
      }
      listStart = current
      failed = none
    } else if (clause.operator === '||') {
      const head = commandHeadOf(clause.words)
      const run = union(current, failed)
      if (head === 'exit' || head === 'return') {
        // `cd dir || exit`: what follows runs only when the change worked.
        if (clauses[index + 1]?.operator !== '|') failed = none
        return [...run]
      }
      current = run
    } else if (clause.operator === '&&') {
      failed = union(failed, current)
    }
    const run = current

    const change = folderChangeOf(clause.words, shell)
    if (!change) return [...run]
    const targets = new Set<AgyEvalContext>()
    let certain = !change.negated
    const back = change.kind === 'popd' || (change.kind === 'cd' && change.args[0] === '-')
    if (back) {
      const returnable = change.kind === 'popd' ? pushed > 0 : changed
      if (!returnable || change.args.length > (change.kind === 'popd' ? 0 : 1)) undetermined = true
      for (const entry of known.values()) targets.add(entry)
      if (change.kind === 'popd') pushed--
    } else {
      for (const from of run) {
        const dir = folderTarget(change.kind as 'cd' | 'pushd', change.args, from, shell)
        if (dir === null) {
          undetermined = true
          targets.add(from)
        } else {
          targets.add(at(dir))
          if (!isExistingFolder(dir)) certain = false
        }
      }
    }
    if (known.size > MAX_TRACKED_FOLDERS) {
      undetermined = true
      return [...run]
    }
    const inPipeline = clause.operator === '|' || clauses[index + 1]?.operator === '|'
    const always = clause.operator === ';' || clause.operator === '&'
    if (certain && always && !inPipeline && !back) {
      changed = true
      if (change.kind === 'pushd') pushed++
    }
    current = targets
    if (clause.operator === '||') current = union(current, before)
    if (inPipeline || change.negated) current = union(current, run)
    if (!certain) failed = union(failed, run)
    return [...run]
  })
  return { runs, visited: [...known.values()], undetermined }
}

/** 评估一条完整终端命令在 Auto 模式下的安全性（支持多行、管道、重定向与命令替换递归检查）。 */
export function evaluateAgyCommand(
  command: string,
  ctx: AgyEvalContext,
  depth = 0,
): CommandVerdict {
  const trimmed = command.trim()
  if (trimmed === '') {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }
  if (depth > 4) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }

  const shell = ctx.shell ?? (ctx.platform === 'win32' ? 'powershell' : 'posix')
  const parsed = parseShellCommand(trimmed, shell)
  if (parsed.unparseable || parsed.clauses.length === 0) {
    // 即使无法完全解析，仍做高危删除关键词扫描以准确标为 destructive。
    const hasDelete = /\b(?:rm|rmdir|unlink|shred|rimraf|mkfs|dd|sudo)\b/.test(trimmed)
    return {
      safe: false,
      risk: hasDelete ? 'destructive' : 'risky',
      reason: t(
        hasDelete
          ? 'antigravity.auto.reason.deleteFiles'
          : 'antigravity.auto.reason.complexCommand',
      ),
      grantPrefix: null,
    }
  }

  const forms =
    shell === 'posix' && !ctx.exportsAssignments
      ? withoutHarmlessAssignments(
          parsed,
          ctx.platform ?? process.platform,
          ctx.homeDir ?? os.homedir(),
        )
      : null
  return (forms ?? [parsed])
    .map((form) => evaluateParsedCommand(form, ctx, depth, shell))
    .reduce(worseVerdict)
}

function evaluateParsedCommand(
  parsed: ParsedCommand,
  ctx: AgyEvalContext,
  depth: number,
  shell: Shell,
): CommandVerdict {
  let verdict: CommandVerdict = SAFE_VERDICT

  // 1. 递归评估所有 $(...) 与反引号子命令。
  for (const sub of parsed.substitutions) {
    const subVerdict = evaluateAgyCommand(sub, ctx, depth + 1)
    verdict = worseVerdict(verdict, subVerdict)
  }
  if (parsed.hasHiddenExpansion) {
    verdict = worseVerdict(verdict, {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    })
  }

  // 2. 检测高危管道组合（如 curl/wget | sh/bash/python/node）。
  for (let i = 1; i < parsed.clauses.length; i++) {
    const prev = parsed.clauses[i - 1]!
    const curr = parsed.clauses[i]!
    if (!curr.pipedFromPrev) continue
    const prevHead = commandHeadOf(prev.words)
    const currHead = commandHeadOf(curr.words)
    if (
      (prevHead === 'curl' || prevHead === 'wget') &&
      currHead !== null &&
      (SHELL_INTERPRETERS.has(currHead) ||
        SCRIPT_INTERPRETERS.has(currHead) ||
        PYTHON_CMD.test(currHead))
    ) {
      verdict = worseVerdict(verdict, {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteScript'),
        grantPrefix: null,
      })
    }
  }

  // 3. 逐条评估每个子句的重定向与主命令。
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const { runs, visited, undetermined } = trackFolders(parsed.clauses, ctx, shell)
  if (undetermined) {
    verdict = worseVerdict(verdict, {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    })
  }
  for (const [index, clause] of parsed.clauses.entries()) {
    for (const at of runs[index]!) {
      for (const readTarget of clause.readRedirects) {
        const canonicalRead = canonicalizePathSync(readTarget, at.cwd, platform, home)
        if (
          canonicalRead === null ||
          isSensitiveReadPath(readTarget, at.cwd, platform, home, workspaceOf(at))
        ) {
          verdict = worseVerdict(verdict, {
            safe: false,
            risk: 'risky',
            reason: t('antigravity.auto.reason.sensitiveRead', { target: readTarget }),
            grantPrefix: null,
          })
        }
      }
      for (const writeTarget of clause.writeRedirects) {
        const expanded = expandLeadingVariable(writeTarget, at)
        const target = expanded ?? writeTarget
        // What follows a leading variable must be plain too, or the path is still unknown.
        const unknown = expanded === null || (expanded !== writeTarget && /[$`]/.test(expanded))
        const sensitive = isSensitiveWritePath(
          target,
          at.cwd,
          platform,
          home,
          at.agentHome,
          workspaceOf(at),
        )
        if (sensitive.sensitive) {
          verdict = worseVerdict(verdict, {
            safe: false,
            risk: 'destructive',
            reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
            grantPrefix: null,
          })
        } else if (unknown || !isInSafeWriteArea(target, at)) {
          verdict = worseVerdict(verdict, {
            safe: false,
            risk: 'risky',
            reason: t('antigravity.auto.reason.outsideWrite', { target: writeTarget }),
            grantPrefix: null,
          })
        }
      }
      if (clause.words.length > 0) {
        const clauseVerdict = evaluateClauseWords(clause.words, clause.heredocBody, at, depth)
        verdict = worseVerdict(verdict, clauseVerdict)
      }
    }
  }
  // A substitution runs wherever its clause does, so it is judged from every folder reached.
  for (const at of visited) {
    if (at === ctx) continue
    for (const sub of parsed.substitutions) {
      verdict = worseVerdict(verdict, evaluateAgyCommand(sub, at, depth + 1))
    }
  }

  // 多子句命令禁止合成单条前缀的本会话授权，避免顺带记住复杂组合命令。
  if (!verdict.safe && (parsed.clauses.length > 1 || parsed.substitutions.length > 0)) {
    verdict = { ...verdict, grantPrefix: null }
  }

  return verdict
}

/** 跳过子句头部环境变量赋值，返回主程序小写基础名。 */
function commandHeadOf(words: readonly string[]): string | null {
  for (const w of words) {
    if (!ENV_ASSIGN.test(w)) return commandBaseName(w)
  }
  return null
}

function evaluateAssignment(name: string): CommandVerdict {
  if (SAFE_ENV_VAR.test(name)) return SAFE_VERDICT
  return {
    safe: false,
    risk: 'risky',
    reason: t('antigravity.auto.reason.sensitiveEnv', { name }),
    grantPrefix: null,
  }
}

function evaluateExportCommand(args: readonly string[]): CommandVerdict {
  for (const arg of args) {
    if (arg.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*$/.test(arg)) continue
    const name = ENV_ASSIGN.exec(arg)?.[1]
    if (name === undefined) {
      // The shell builds the name itself, so which variable it sets is unknown.
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.complexCommand'),
        grantPrefix: null,
      }
    }
    const assigned = evaluateAssignment(name)
    if (!assigned.safe) return assigned
  }
  return SAFE_VERDICT
}

/** 评估单个子句的词列表（去除安全环境变量前缀后分派到各命令规则）。 */
function evaluateClauseWords(
  rawWords: readonly string[],
  heredocBody: string | null,
  ctx: AgyEvalContext,
  depth: number,
): CommandVerdict {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  let start = 0
  // `!` only negates the exit status of the command after it.
  while (rawWords[start] === '!') start++
  for (; start < rawWords.length; start++) {
    const m = ENV_ASSIGN.exec(rawWords[start]!)
    if (!m) break
    const assigned = evaluateAssignment(m[1]!)
    if (!assigned.safe) return assigned
  }
  const words = rawWords.slice(start)
  if (words.length === 0) return SAFE_VERDICT

  const first = words[0]!
  // 动态命令名（如 $CMD 或含通配符/命令替换的命令头）无法判定，保守拦截。
  if (/[$`*?[\]]/.test(first) || first.startsWith('-')) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }

  const head = commandBaseName(first)
  const args = words.slice(1)

  // Shell 关键字（说明存在未拆开的控制流，保守拦截）。
  if (
    [
      'if',
      'then',
      'else',
      'elif',
      'fi',
      'for',
      'while',
      'until',
      'do',
      'done',
      'case',
      'esac',
      'function',
    ].includes(head)
  ) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }

  // 1. 删除类命令：始终拦截并标 destructive，区分核心文件提示。
  if (DELETE_COMMANDS.has(head)) {
    const targets = args.filter((a) => !a.startsWith('-'))
    const hitsCore = targets.some((target) =>
      isCoreProjectPath(target, ctx.cwd, platform, home, workspaceOf(ctx)),
    )
    const recursive = args.some((a) => /^-[A-Za-z]*[rR]/.test(a) || a === '--recursive')
    return {
      safe: false,
      risk: 'destructive',
      reason: hitsCore
        ? t('antigravity.auto.reason.deleteCore', {
            target:
              targets.find((x) =>
                isCoreProjectPath(x, ctx.cwd, platform, home, workspaceOf(ctx)),
              ) ??
              targets[0] ??
              '',
          })
        : recursive
          ? t('antigravity.auto.reason.deleteRecursive')
          : t('antigravity.auto.reason.deleteFiles'),
      grantPrefix: null,
    }
  }

  // 2. 提权、磁盘格式化与系统关机：始终 destructive。
  if (PRIVILEGED_OR_SYSTEM_COMMANDS.has(head) || /^(?:mkfs|newfs)[._]/.test(head)) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.privilegedCommand', { command: head }),
      grantPrefix: null,
    }
  }

  // 3. 权限修改与终止进程：始终拦截。
  if (SYSTEM_MUTATION_COMMANDS.has(head)) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.systemMutation', { command: head }),
      grantPrefix: null,
    }
  }

  // 4. 不透明执行命令：保守拦截。
  if (OPAQUE_COMMANDS.has(head)) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.opaqueCommand', { command: head }),
      grantPrefix: null,
    }
  }

  // 5. 透明包装器解包（env / timeout / nice / xargs 等）。
  if (WRAPPERS.has(head)) {
    if (head === 'xargs') {
      const unwrapped = unwrapXargs(args)
      if (!unwrapped || unwrapped.inner.length === 0) {
        return {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.complexCommand'),
          grantPrefix: null,
        }
      }
      const innerVerdict = evaluateClauseWords(unwrapped.inner, heredocBody, ctx, depth + 1)
      if (unwrapped.conservative) {
        return worseVerdict(
          {
            safe: false,
            risk: 'risky',
            reason: t('antigravity.auto.reason.complexCommand'),
            grantPrefix: null,
          },
          innerVerdict,
        )
      }
      return innerVerdict
    }
    const inner = unwrapWrapper(head, args)
    if (!inner || inner.length === 0) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.complexCommand'),
        grantPrefix: null,
      }
    }
    return evaluateClauseWords(inner, heredocBody, ctx, depth + 1)
  }

  // 6. Shell 解释器（sh -c / bash -lc 等递归评估内层命令）。
  if (SHELL_INTERPRETERS.has(head)) {
    return evaluateShellInterpreter(head, args, heredocBody, ctx, depth)
  }

  // 7. 脚本解释器（node / python3 / ruby 等）。
  if (SCRIPT_INTERPRETERS.has(head) || PYTHON_CMD.test(head)) {
    return evaluateScriptInterpreter(head, args, heredocBody, ctx)
  }

  // 8. 具体高关注 CLI 精细判定。
  switch (head) {
    case 'export':
      return evaluateExportCommand(args)
    case 'git':
      return evaluateGitCommand(args, ctx)
    case 'gh':
      return evaluateGhCommand(args)
    case 'find':
      return evaluateFindCommand(args)
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk':
      return evaluateAwkCommand(args, ctx)
    case 'sed':
      return evaluateSedCommand(args, ctx)
    case 'mv':
    case 'cp':
    case 'ln':
    case 'tee':
    case 'touch':
    case 'mkdir':
    case 'install':
      return evaluateFileMutationCommand(head, args, ctx)
    case 'rsync':
      return evaluateRsyncCommand(args)
    case 'tar':
      return evaluateTarCommand(args)
    case 'curl':
    case 'wget':
      return evaluateNetworkCommand(head, args, ctx)
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'npx':
    case 'pnpx':
    case 'bunx':
    case 'uvx':
    case 'uv':
    case 'cargo':
    case 'poetry':
      return evaluatePackageToolCommand(head, args, heredocBody, ctx, depth)
    case 'defaults':
      return evaluateDefaultsCommand(args)
    case 'launchctl':
      return args[0] === 'list' || args[0] === 'print'
        ? SAFE_VERDICT
        : {
            safe: false,
            risk: 'risky',
            reason: t('antigravity.auto.reason.systemMutation', { command: 'launchctl' }),
            grantPrefix: null,
          }
    case 'brew':
      return evaluateBrewCommand(args)
    case 'docker':
    case 'podman':
    case 'kubectl':
    case 'helm':
    case 'terraform':
    case 'wrangler':
    case 'vercel':
    case 'fly':
    case 'flyctl':
      return evaluateInfraCommand(head, args)
    case 'sqlite3':
      return evaluateSqliteCommand(args)
    default:
      break
  }

  // 9. 文件读取类命令：校验是否存在读取敏感凭据路径的参数。
  if (FILE_READ_COMMANDS.has(head)) {
    for (const arg of args) {
      if (arg.startsWith('-')) continue
      if (isSensitiveReadPath(arg, ctx.cwd, platform, home, workspaceOf(ctx))) {
        return {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.sensitiveRead', { target: arg }),
          grantPrefix: null,
        }
      }
    }
  }

  // 10. 通用 CLI 兜底安全扫描：含危险破坏子命令词或 --delete/--destroy/--purge 标志则拦截。
  if (
    args.some((arg) =>
      /^(?:--delete|--destroy|--purge|--wipe|--force-delete)$/.test(arg.toLowerCase()),
    )
  ) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.destructiveCommand', { command: head }),
      grantPrefix: null,
    }
  }

  return SAFE_VERDICT
}

function evaluateShellInterpreter(
  head: string,
  args: readonly string[],
  heredocBody: string | null,
  ctx: AgyEvalContext,
  depth: number,
): CommandVerdict {
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) return SAFE_VERDICT
  // sh -c "..." / bash -lc "..." / zsh -c "..."
  if (args.length >= 2 && /^-[A-Za-z]*c$/.test(args[0]!)) {
    const exportsAssignments = ctx.exportsAssignments || /[ak]/.test(args[0]!)
    return evaluateAgyCommand(args[1]!, { ...ctx, exportsAssignments }, depth + 1)
  }
  if (heredocBody !== null) {
    return evaluateAgyCommand(heredocBody, ctx, depth + 1)
  }
  // 执行外部脚本文件：非安全区域或无法审查其内部命令，保守拦截。
  const script = args.find((a) => !a.startsWith('-'))
  if (script && isInSafeWriteArea(script, ctx)) {
    return SAFE_VERDICT
  }
  return {
    safe: false,
    risk: 'risky',
    reason: t('antigravity.auto.reason.opaqueCommand', { command: head }),
    grantPrefix: null,
  }
}

/** 扫描内联脚本中是否存在破坏性删除、子进程执行、敏感凭据访问或文件写入。 */
const INLINE_DESTRUCTIVE =
  /\b(?:rmtree|unlink|unlinkSync|rmSync|rmdir|rmdirSync|shutil\.|os\.system|subprocess\.|child_process|execSync|execFileSync|spawnSync|sudo|chmod|chown|kill|pkill|osascript|DELETE\s+FROM|DROP\s+TABLE|TRUNCATE\s+TABLE)\b|\b(?:remove|spawn|system|popen|shell_exec|passthru)\s*\(|(?:~\/\.ssh|\/\.ssh\/|\/\.aws\/|\/\.gnupg\/|Keychain|\/etc\/shadow|\/etc\/passwd|\.env\b)/i
const INLINE_WRITE =
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|open\([^)]*['"`][wax+]|INSERT\s+INTO|UPDATE\s+\w+\s+SET)\b/i

const NODE_LIKE_INTERPRETERS = new Set(['node', 'nodejs', 'tsx', 'ts-node', 'bun'])
const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
  '--max-old-space-size',
  '--inspect-port',
  '--title',
])

function evaluateInlineSnippets(head: string, snippets: readonly string[]): CommandVerdict {
  let verdict: CommandVerdict = SAFE_VERDICT
  for (const snippet of snippets) {
    const code =
      NODE_LIKE_INTERPRETERS.has(head) || head === 'deno'
        ? withoutEnvironmentReads(snippet)
        : snippet
    if (INLINE_DESTRUCTIVE.test(code)) {
      verdict = worseVerdict(verdict, {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.destructiveScript', { command: head }),
        grantPrefix: null,
      })
    } else if (INLINE_WRITE.test(code)) {
      verdict = worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.sensitiveScript', { command: head }),
        grantPrefix: null,
      })
    }
  }
  return verdict
}

function evaluateScriptInterpreter(
  head: string,
  args: readonly string[],
  heredocBody: string | null,
  ctx: AgyEvalContext,
): CommandVerdict {
  if (args.length === 1 && ['--version', '-v', '-V', '--help', '-h'].includes(args[0]!)) {
    return SAFE_VERDICT
  }
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const opaqueVerdict = (label: string = head): CommandVerdict => ({
    safe: false,
    risk: 'risky',
    reason: t('antigravity.auto.reason.opaqueCommand', { command: label }),
    grantPrefix: null,
  })

  const inlineSnippets: string[] = heredocBody !== null ? [heredocBody] : []

  if (PYTHON_CMD.test(head)) {
    let hasModule = false
    let pythonModule: string | null = null
    let scriptFile: string | null = null
    const extraFileArgs: string[] = []
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--') {
        const next = args[i + 1]
        if (next !== undefined) scriptFile = next
        break
      }
      if (arg === '-' || !arg.startsWith('-')) {
        scriptFile = arg
        break
      }
      if (arg.startsWith('--')) {
        if (
          arg === '--version' ||
          arg === '--help' ||
          /^--check-hash-based-pycs=(?:default|always|never)$/.test(arg)
        ) {
          continue
        }
        return opaqueVerdict()
      }
      let done = false
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!
        if ('bBdEhiIJOqRsSuvVx'.includes(flag)) continue
        if (flag === 'c') {
          const code = j < arg.length - 1 ? arg.slice(j + 1) : args[++i]
          if (code === undefined) return opaqueVerdict()
          inlineSnippets.push(code)
          done = true
          break
        }
        if (flag === 'm') {
          const mod = j < arg.length - 1 ? arg.slice(j + 1) : args[++i]
          if (mod === undefined || !SAFE_PYTHON_MODULES.has(mod)) {
            return opaqueVerdict(mod ? `${head} -m ${mod}` : `${head} -m`)
          }
          hasModule = true
          pythonModule = mod
          for (let k = i + 1; k < args.length; k++) {
            const candidate = args[k]!
            if (!candidate.startsWith('-')) extraFileArgs.push(candidate)
          }
          done = true
          break
        }
        if (flag === 'W' || flag === 'X') {
          if (j === arg.length - 1) {
            if (args[i + 1] === undefined) return opaqueVerdict()
            i++
          }
          break
        }
        return opaqueVerdict()
      }
      if (done) break
    }

    if (inlineSnippets.length > 0) {
      const inlineVerdict = evaluateInlineSnippets(head, inlineSnippets)
      if (!inlineVerdict.safe) return inlineVerdict
      if (!hasModule && (scriptFile === null || scriptFile === '-')) return SAFE_VERDICT
    }
    if (hasModule) {
      for (const candidate of extraFileArgs) {
        if (isSensitiveReadPath(candidate, ctx.cwd, platform, home, workspaceOf(ctx))) {
          return {
            safe: false,
            risk: 'risky',
            reason: t('antigravity.auto.reason.sensitiveRead', { target: candidate }),
            grantPrefix: null,
          }
        }
      }
      if (pythonModule === 'json.tool' && extraFileArgs.length >= 2) {
        for (const outTarget of extraFileArgs.slice(1)) {
          const sensitive = isSensitiveWritePath(
            outTarget,
            ctx.cwd,
            platform,
            home,
            ctx.agentHome,
            workspaceOf(ctx),
          )
          if (sensitive.sensitive) {
            return {
              safe: false,
              risk: 'destructive',
              reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
              grantPrefix: null,
            }
          }
          if (!isInSafeWriteArea(outTarget, ctx)) {
            return {
              safe: false,
              risk: 'risky',
              reason: t('antigravity.auto.reason.outsideWrite', { target: outTarget }),
              grantPrefix: null,
            }
          }
        }
      }
      return SAFE_VERDICT
    }
    if (scriptFile === null || scriptFile === '-') {
      return opaqueVerdict()
    }
    if (isSensitiveReadPath(scriptFile, ctx.cwd, platform, home, workspaceOf(ctx))) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.sensitiveRead', { target: scriptFile }),
        grantPrefix: null,
      }
    }
    const isAbs =
      platform === 'win32'
        ? /^[A-Za-z]:[/\\]|^\\\\/.test(scriptFile)
        : scriptFile.startsWith('/') || scriptFile.startsWith('~/')
    if ((isAbs || ctx.workspace !== undefined) && !isInSafeWriteArea(scriptFile, ctx)) {
      return opaqueVerdict()
    }
    return SAFE_VERDICT
  }

  // Handle bun/deno subcommands before flag scanning.
  let scanStart = 0
  if (head === 'bun' || head === 'deno') {
    const sub = args[0]
    if (sub === 'eval' || sub === 'repl') {
      return opaqueVerdict(`${head} ${sub}`)
    }
    if (sub === 'x') {
      return evaluateClauseWords(args.slice(1), null, ctx, 1)
    }
    if (sub === 'run') {
      scanStart = 1
    }
  }

  // Scan ALL inline-code flags (both separate and attached) without breaking on the first match.
  let scriptFile: string | null = null
  const isNodeLike = NODE_LIKE_INTERPRETERS.has(head)
  const isPerlOrRuby = head === 'perl' || head === 'ruby'
  const isPhp = head === 'php'

  for (let i = scanStart; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      const next = args[i + 1]
      if (next !== undefined) scriptFile = next
      break
    }
    if (arg === '-' || !arg.startsWith('-')) {
      scriptFile = arg
      break
    }

    // Long inline-code flags (`--eval`, `--eval=...`, `--print`, `--print=...`, etc.).
    const longInlineEq =
      /^--(?:eval|print|run|execute|command|process-begin|process-code|process-end)=(.*)$/s.exec(
        arg,
      )
    if (longInlineEq) {
      inlineSnippets.push(longInlineEq[1]!)
      continue
    }
    if (
      [
        '--eval',
        '--print',
        '--run',
        '--execute',
        '--command',
        '--process-begin',
        '--process-code',
        '--process-end',
      ].includes(arg)
    ) {
      const code = args[++i]
      if (code === undefined) return opaqueVerdict()
      inlineSnippets.push(code)
      continue
    }

    if (isNodeLike) {
      const loaderEq = /^--(?:require|import|loader|experimental-loader)=(.+)$/i.exec(arg)
      if (loaderEq) {
        const val = loaderEq[1]!
        const isAbsLoader =
          platform === 'win32'
            ? /^[A-Za-z]:[/\\]|^\\\\/.test(val)
            : val.startsWith('/') || val.startsWith('~/')
        if (/^data:/i.test(val) || (isAbsLoader && !isInSafeWriteArea(val, ctx))) {
          return opaqueVerdict()
        }
        continue
      }
      if (NODE_VALUE_FLAGS.has(arg)) {
        const val = args[++i]
        if (val === undefined) return opaqueVerdict()
        const isAbsLoader =
          platform === 'win32'
            ? /^[A-Za-z]:[/\\]|^\\\\/.test(val)
            : val.startsWith('/') || val.startsWith('~/')
        if (
          /^data:/i.test(val) ||
          ((arg === '-r' ||
            arg === '--require' ||
            arg === '--import' ||
            arg === '--loader' ||
            arg === '--experimental-loader') &&
            isAbsLoader &&
            !isInSafeWriteArea(val, ctx))
        ) {
          return opaqueVerdict()
        }
        continue
      }
      if (arg === '-e' || arg === '-p' || arg === '-pe' || arg === '-ep') {
        const code = args[++i]
        if (code === undefined) return opaqueVerdict()
        inlineSnippets.push(code)
        continue
      }
      if (arg.startsWith('-pe') || arg.startsWith('-ep')) {
        inlineSnippets.push(arg.slice(3))
        continue
      }
      if (arg.startsWith('-e') || arg.startsWith('-p')) {
        inlineSnippets.push(arg.slice(2))
        continue
      }
      continue
    }

    if (isPerlOrRuby) {
      if (!arg.startsWith('--')) {
        for (let j = 1; j < arg.length; j++) {
          const flag = arg[j]!
          if (flag === 'e' || (head === 'perl' && flag === 'E')) {
            const code = j < arg.length - 1 ? arg.slice(j + 1) : args[++i]
            if (code === undefined) return opaqueVerdict()
            inlineSnippets.push(code)
            break
          }
          if (flag === 'i') {
            return opaqueVerdict()
          }
        }
      }
      continue
    }

    if (isPhp) {
      if (!arg.startsWith('--') && arg.length >= 2 && 'rRBEF'.includes(arg[1]!)) {
        const code = arg.length > 2 ? arg.slice(2) : args[++i]
        if (code === undefined) return opaqueVerdict()
        inlineSnippets.push(code)
        continue
      }
      continue
    }

    // Generic fallback for any other script interpreter (`-c`, `-e`, `-p`, attached or separate).
    if (!arg.startsWith('--') && arg.length >= 2 && 'cep'.includes(arg[1]!)) {
      const code = arg.length > 2 ? arg.slice(2) : args[++i]
      if (code === undefined) return opaqueVerdict()
      inlineSnippets.push(code)
      continue
    }
  }

  if (inlineSnippets.length > 0) {
    const inlineVerdict = evaluateInlineSnippets(head, inlineSnippets)
    if (!inlineVerdict.safe) return inlineVerdict
    if (scriptFile === null || scriptFile === '-') return SAFE_VERDICT
  }

  if (scriptFile === null || scriptFile === '-') {
    return opaqueVerdict()
  }
  if (scriptFile) {
    if (
      /^[A-Za-z][\w+.-]*:/.test(scriptFile) &&
      !(platform === 'win32' && /^[A-Za-z]:[/\\]/.test(scriptFile))
    ) {
      return opaqueVerdict()
    }
    if (isSensitiveReadPath(scriptFile, ctx.cwd, platform, home, workspaceOf(ctx))) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.sensitiveRead', { target: scriptFile }),
        grantPrefix: null,
      }
    }
    const isAbs =
      platform === 'win32'
        ? /^[A-Za-z]:[/\\]|^\\\\/.test(scriptFile)
        : scriptFile.startsWith('/') || scriptFile.startsWith('~/')
    if ((isAbs || ctx.workspace !== undefined) && !isInSafeWriteArea(scriptFile, ctx)) {
      return opaqueVerdict()
    }
  }
  return SAFE_VERDICT
}

const GIT_SAFE_OPTIONS = new Set([
  '--no-pager',
  '-P',
  '-p',
  '--paginate',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
])
const GIT_VALUE_OPTIONS = new Set(['-C', '--namespace'])
const GIT_SAFE_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'annotate',
  'ls-files',
  'ls-tree',
  'rev-parse',
  'rev-list',
  'describe',
  'shortlog',
  'cat-file',
  'show-ref',
  'merge-base',
  'name-rev',
  'for-each-ref',
  'check-ignore',
  'check-attr',
  'whatchanged',
  'range-diff',
  'cherry',
  'show-branch',
  'count-objects',
  'diff-tree',
  'diff-files',
  'diff-index',
  'version',
  'help',
  'add',
  'commit',
  'init',
])
const GIT_FORCE_FLAG = /^(?:--force|--hard|-f|-D|--delete)$|^--force-/

const GIT_CLONE_VALUE_LONG_OPTIONS = new Set([
  '--origin',
  '--branch',
  '--depth',
  '--shallow-since',
  '--shallow-exclude',
  '--reference',
  '--reference-if-able',
  '--filter',
  '--jobs',
  '--revision',
  '--ref-format',
  '--object-format',
  '--server-option',
  '--bundle-uri',
])
const GIT_CLONE_VALUE_SHORT_OPTIONS = new Set(['-o', '-b', '-j'])

function deriveGitCloneDirName(repo: string): string | null {
  const trimmed = repo.replace(/[/\\]+$/, '')
  if (!trimmed) return null
  const lastSep = Math.max(
    trimmed.lastIndexOf('/'),
    trimmed.lastIndexOf('\\'),
    trimmed.lastIndexOf(':'),
  )
  let name = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed
  if (name.endsWith('.git')) name = name.slice(0, -'.git'.length)
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return null
  }
  return name
}

function evaluateGitCloneCommand(
  rest: readonly string[],
  effectiveCwd: string | null,
  ctx: AgyEvalContext,
): CommandVerdict {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const dangerousFlag = (reasonKey: 'gitConfigFlag' | 'complexCommand'): CommandVerdict => ({
    safe: false,
    risk: 'risky',
    reason: t(
      reasonKey === 'gitConfigFlag'
        ? 'antigravity.auto.reason.gitConfigFlag'
        : 'antigravity.auto.reason.complexCommand',
    ),
    grantPrefix: null,
  })

  const positionals: string[] = []
  let endOfOptions = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (endOfOptions || !arg.startsWith('-') || arg === '-') {
      positionals.push(arg)
      continue
    }
    if (arg === '--') {
      endOfOptions = true
      continue
    }
    if (arg.startsWith('--')) {
      if (/^--(?:config|git-dir|work-tree)(?:=|$)/.test(arg)) {
        return dangerousFlag('gitConfigFlag')
      }
      if (/^--(?:upload-pack|template|separate-git-dir|output)(?:=|$)/.test(arg)) {
        return dangerousFlag('complexCommand')
      }
      if (GIT_CLONE_VALUE_LONG_OPTIONS.has(arg)) {
        if (rest[i + 1] === undefined) return dangerousFlag('complexCommand')
        i++
      }
      continue
    }
    // Short options: reject `-c` (`--config`) and `-u` (`--upload-pack`), including bundled/attached forms.
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]!
      if (flag === 'c') return dangerousFlag('gitConfigFlag')
      if (flag === 'u') return dangerousFlag('complexCommand')
      if (GIT_CLONE_VALUE_SHORT_OPTIONS.has(`-${flag}`)) {
        if (j === arg.length - 1) {
          if (rest[i + 1] === undefined) return dangerousFlag('complexCommand')
          i++
        }
        break
      }
    }
  }

  if (positionals.length === 0 || positionals.length > 2) {
    return dangerousFlag('complexCommand')
  }

  const rawDest =
    positionals.length === 2 ? positionals[1]! : deriveGitCloneDirName(positionals[0]!)
  if (rawDest === null) {
    return dangerousFlag('complexCommand')
  }

  const resolvedDest = canonicalizePathSync(rawDest, effectiveCwd, platform, home)
  if (resolvedDest === null) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.outsideWrite', { target: rawDest }),
      grantPrefix: null,
    }
  }
  const sensitive = isSensitiveWritePath(
    resolvedDest,
    ctx.cwd,
    platform,
    home,
    ctx.agentHome,
    workspaceOf(ctx),
  )
  if (sensitive.sensitive) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
      grantPrefix: null,
    }
  }
  if (!isInSafeWriteArea(resolvedDest, ctx)) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.outsideWrite', { target: rawDest }),
      grantPrefix: null,
    }
  }
  return SAFE_VERDICT
}

const GIT_CONFIG_WRITE_FLAGS = new Set([
  '--add',
  '--unset',
  '--unset-all',
  '--replace-all',
  '--rename-section',
  '--remove-section',
  '--edit',
  '-e',
  '--comment',
])

const GIT_CONFIG_READ_FLAGS = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--list',
  '-l',
])

const GIT_CONFIG_VALUE_FLAGS = new Set([
  '-f',
  '--file',
  '--blob',
  '--type',
  '--default',
  '--value',
  '--fixed-value',
])

const GIT_CONFIG_READ_SUBCOMMANDS = new Set(['get', 'list'])
const GIT_CONFIG_WRITE_SUBCOMMANDS = new Set([
  'set',
  'unset',
  'rename-section',
  'remove-section',
  'edit',
])

function isGitConfigReadOnly(rest: readonly string[]): boolean {
  let hasExplicitReadFlag = false
  let positionalCount = 0
  let firstPositional: string | null = null
  let expectFlagValue = false
  let afterDoubleDash = false

  for (const arg of rest) {
    if (expectFlagValue) {
      expectFlagValue = false
      continue
    }
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
      if (GIT_CONFIG_WRITE_FLAGS.has(flag)) return false
      if (GIT_CONFIG_READ_FLAGS.has(flag)) hasExplicitReadFlag = true
      if (!arg.includes('=') && GIT_CONFIG_VALUE_FLAGS.has(flag)) {
        expectFlagValue = true
      }
      continue
    }
    positionalCount++
    if (firstPositional === null) firstPositional = arg
  }

  if (firstPositional !== null && GIT_CONFIG_WRITE_SUBCOMMANDS.has(firstPositional)) {
    return false
  }
  if (firstPositional !== null && GIT_CONFIG_READ_SUBCOMMANDS.has(firstPositional)) {
    return true
  }
  if (hasExplicitReadFlag) return true
  return positionalCount === 1
}

function evaluateGitCommand(args: readonly string[], ctx: AgyEvalContext): CommandVerdict {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  let effectiveCwd = ctx.cwd
  let i = 0
  for (; i < args.length && args[i]!.startsWith('-'); i++) {
    const arg = args[i]!
    if (GIT_VALUE_OPTIONS.has(arg)) {
      const val = args[i + 1]
      if (val === undefined) {
        return {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.gitConfigFlag'),
          grantPrefix: null,
        }
      }
      if (arg === '-C') {
        effectiveCwd = canonicalizePathSync(val, effectiveCwd, platform, home)
      }
      i++
    } else if (!GIT_SAFE_OPTIONS.has(arg) && !/^--namespace=/.test(arg)) {
      // Top-level `-c`, `--git-dir`, `--work-tree`, etc. can redirect repo config or execute hooks/pagers.
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.gitConfigFlag'),
        grantPrefix: null,
      }
    }
  }
  const sub = args[i]
  if (!sub) return SAFE_VERDICT
  const rest = args.slice(i + 1)

  if (sub === 'clone') {
    return evaluateGitCloneCommand(rest, effectiveCwd, ctx)
  }

  if (gitWrites(sub, rest)) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }

  // 明确破坏性的 git 子命令（不提供本会话允许）。
  if (sub === 'clean' || sub === 'rm' || sub === 'filter-branch' || sub === 'filter-repo') {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.gitDestructive', { command: `git ${sub}` }),
      grantPrefix: null,
    }
  }
  if (sub === 'reset') {
    const hard = rest.some((a) => a === '--hard' || a === '--merge')
    return {
      safe: false,
      risk: hard ? 'destructive' : 'risky',
      reason: t('antigravity.auto.reason.gitDestructive', {
        command: hard ? 'git reset --hard' : 'git reset',
      }),
      grantPrefix: null,
    }
  }
  if (sub === 'push') {
    const force = rest.some((a) => GIT_FORCE_FLAG.test(a))
    return {
      safe: false,
      risk: force ? 'destructive' : 'risky',
      reason: t(force ? 'antigravity.auto.reason.gitForcePush' : 'antigravity.auto.reason.gitPush'),
      grantPrefix: force ? null : ['git', 'push'],
    }
  }
  if (sub === 'restore' || (sub === 'checkout' && rest.includes('--'))) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.gitDiscard'),
      grantPrefix: null,
    }
  }
  if (sub === 'checkout' || sub === 'switch') {
    const force = rest.some((a) => a === '-f' || a === '--force' || a === '--discard-changes')
    return force
      ? {
          safe: false,
          risk: 'destructive',
          reason: t('antigravity.auto.reason.gitDiscard'),
          grantPrefix: null,
        }
      : SAFE_VERDICT
  }
  if (sub === 'branch') {
    const deletes = rest.some((a) => a === '-d' || a === '-D' || a === '--delete' || a === '-M')
    return deletes
      ? {
          safe: false,
          risk: 'destructive',
          reason: t('antigravity.auto.reason.gitDestructive', { command: 'git branch -D' }),
          grantPrefix: null,
        }
      : SAFE_VERDICT
  }
  if (sub === 'tag') {
    const deletes = rest.some((a) => a === '-d' || a === '--delete')
    return deletes
      ? {
          safe: false,
          risk: 'destructive',
          reason: t('antigravity.auto.reason.gitDestructive', { command: 'git tag -d' }),
          grantPrefix: null,
        }
      : SAFE_VERDICT
  }
  if (sub === 'stash') {
    const action = rest[0]
    if (action === 'drop' || action === 'clear') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.gitDestructive', { command: `git stash ${action}` }),
        grantPrefix: null,
      }
    }
    return SAFE_VERDICT
  }
  if (sub === 'worktree') {
    const action = rest[0]
    if (action === 'remove' || action === 'prune') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.gitDestructive', { command: `git worktree ${action}` }),
        grantPrefix: null,
      }
    }
    return SAFE_VERDICT
  }
  if (sub === 'rebase' || sub === 'merge' || sub === 'cherry-pick' || sub === 'pull') {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.gitRewrite', { command: `git ${sub}` }),
      grantPrefix: ['git', sub],
    }
  }
  if (sub === 'config') {
    return isGitConfigReadOnly(rest)
      ? SAFE_VERDICT
      : {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.sensitiveWrite', { target: 'git config' }),
          grantPrefix: null,
        }
  }
  if (sub === 'fetch' || sub === 'ls-remote') {
    return rest.some((a) => /^--(?:upl|exe)|^-u/.test(a))
      ? {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.complexCommand'),
          grantPrefix: null,
        }
      : SAFE_VERDICT
  }
  if (sub === 'grep') {
    return rest.some((a) => /^-[^-]*O|^--op/.test(a))
      ? {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.complexCommand'),
          grantPrefix: null,
        }
      : SAFE_VERDICT
  }
  if (sub === 'remote') {
    const action = rest.find((a) => !a.startsWith('-'))
    if (!action || action === 'show' || action === 'get-url') return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.gitRewrite', { command: `git remote ${action}` }),
      grantPrefix: null,
    }
  }
  if (GIT_SAFE_SUBCOMMANDS.has(sub)) return SAFE_VERDICT
  return {
    safe: false,
    risk: 'risky',
    reason: t('antigravity.auto.reason.gitRewrite', { command: `git ${sub}` }),
    grantPrefix: ['git', sub],
  }
}

/** Strips a single leading `=` from an attached short-flag value (e.g. `-X=DELETE` -> `DELETE`). */
function stripShortFlagEquals(raw: string): string {
  return raw.startsWith('=') ? raw.slice(1) : raw
}

const GH_API_BODY_LONG_FLAGS = new Set(['--field', '--raw-field', '--input'])
const GH_API_VALUE_LONG_FLAGS = new Set([
  '--header',
  '--hostname',
  '--cache',
  '--jq',
  '--preview',
  '--template',
])

function isGhAuthShowTokenFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    if (
      arg === '-h' ||
      arg === '--hostname' ||
      arg === '--jq' ||
      arg === '--json' ||
      arg === '--template'
    ) {
      i++
      continue
    }
    if (
      arg === '--show-token' ||
      (arg.startsWith('--show-token=') && arg.toLowerCase() !== '--show-token=false')
    ) {
      return true
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!
        const tail = arg.slice(j + 1)
        // `-h` consumes the rest of the short-flag cluster (or the next arg) as the hostname value.
        if (flag === 'h') {
          if (tail.length === 0 && i + 1 < args.length) i++
          break
        }
        if (flag === 't') {
          if (!tail.startsWith('=') || tail.slice(1).toLowerCase() !== 'false') {
            return true
          }
          break
        }
        // Boolean short flag with an explicit `=...` value (e.g. `-a=true`); stop scanning flags.
        if (tail.startsWith('=')) break
      }
    }
  }
  return false
}

function evaluateGhCommand(args: readonly string[]): CommandVerdict {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '--') break
    if (arg === '-R' || arg === '--repo' || arg === '--hostname' || arg === '--host') {
      if (i + 1 >= args.length) {
        return {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.remoteWrite', { command: 'gh' }),
          grantPrefix: null,
        }
      }
      i += 2
      continue
    }
    if (
      (arg.startsWith('-R') && arg.length > 2) ||
      arg.startsWith('--repo=') ||
      arg.startsWith('--hostname=') ||
      arg.startsWith('--host=')
    ) {
      i++
      continue
    }
    if (
      arg === '-h' ||
      arg === '--help' ||
      arg === '--version' ||
      arg.startsWith('-h=') ||
      arg.startsWith('--help=') ||
      arg.startsWith('--version=')
    ) {
      if (i === 0 && args.length === 1) return SAFE_VERDICT
      i++
      continue
    }
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh ${arg}` }),
      grantPrefix: null,
    }
  }

  const group = args[i]
  if (!group) return SAFE_VERDICT
  if (group === '--') {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: 'gh' }),
      grantPrefix: null,
    }
  }
  if (group === 'help' || group === 'status') return SAFE_VERDICT

  const rest = args.slice(i + 1)

  if (group === 'api') {
    let sawDeleteMethod = false
    let sawNonGetMethod = false
    let hasMalformedMethod = false
    let hasBody = false
    const recordApiMethod = (rawMethod: string | undefined): void => {
      if (rawMethod === undefined || rawMethod.trim() === '') {
        sawNonGetMethod = true
        hasMalformedMethod = true
        return
      }
      if (rawMethod.trim().toUpperCase() === 'DELETE') {
        sawDeleteMethod = true
      }
      if (rawMethod.toUpperCase() !== 'GET') {
        sawNonGetMethod = true
      }
    }

    for (let k = 0; k < rest.length; k++) {
      const a = rest[k]!
      if (a === '--') break
      if (!a.startsWith('-') || a === '-') continue

      if (a.startsWith('--')) {
        const eq = a.indexOf('=')
        const name = eq === -1 ? a : a.slice(0, eq)
        const hasEq = eq !== -1
        if (name === '--method') {
          recordApiMethod(hasEq ? a.slice(eq + 1) : rest[++k])
          continue
        }
        if (GH_API_BODY_LONG_FLAGS.has(name)) {
          hasBody = true
          if (!hasEq && k + 1 < rest.length) k++
          continue
        }
        if (GH_API_VALUE_LONG_FLAGS.has(name)) {
          if (!hasEq && k + 1 < rest.length) k++
          continue
        }
        continue
      }

      // Short flags support attached (`-XDELETE`), `=` (`-X=DELETE`), separate (`-X DELETE`),
      // and bundled boolean+value forms (`-iX=DELETE`, `-if=key=val`).
      for (let s = 1; s < a.length; s++) {
        const flag = a[s]!
        const tail = a.slice(s + 1)
        if (flag === 'X') {
          recordApiMethod(tail.length > 0 ? stripShortFlagEquals(tail) : rest[++k])
          break
        }
        if (flag === 'f' || flag === 'F') {
          hasBody = true
          if (tail.length === 0 && k + 1 < rest.length) k++
          break
        }
        if (flag === 'H' || flag === 'q' || flag === 'p' || flag === 't') {
          if (tail.length === 0 && k + 1 < rest.length) k++
          break
        }
        if (tail.startsWith('=')) break
      }
    }
    if (sawDeleteMethod) {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: 'gh api DELETE' }),
        grantPrefix: null,
      }
    }
    if (sawNonGetMethod || hasBody) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.remoteWrite', { command: 'gh api' }),
        grantPrefix: i === 0 && !hasMalformedMethod ? ['gh', 'api'] : null,
      }
    }
    return SAFE_VERDICT
  }

  // Skip leading repo/host flags between `<group>` and `<sub>` so forms like
  // `gh pr -R owner/repo merge 1` still reach the subcommand check.
  // For `auth` and `config`, `-h` is `--hostname`/`--host` rather than `--help`.
  const shortHIsHost = group === 'auth' || group === 'config'
  let j = 0
  while (j < rest.length && rest[j]!.startsWith('-')) {
    const arg = rest[j]!
    if (arg === '--') break
    if (
      arg === '-R' ||
      arg === '--repo' ||
      arg === '--hostname' ||
      arg === '--host' ||
      (shortHIsHost && arg === '-h')
    ) {
      if (j + 1 >= rest.length) {
        return {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.remoteWrite', { command: `gh ${group}` }),
          grantPrefix: null,
        }
      }
      j += 2
      continue
    }
    if (
      (arg.startsWith('-R') && arg.length > 2) ||
      arg.startsWith('--repo=') ||
      arg.startsWith('--hostname=') ||
      arg.startsWith('--host=') ||
      (shortHIsHost && arg.startsWith('-h') && arg.length > 2)
    ) {
      j++
      continue
    }
    if (
      arg === '--help' ||
      arg.startsWith('--help=') ||
      (!shortHIsHost && (arg === '-h' || arg.startsWith('-h=')))
    ) {
      if (j === 0 && rest.length === 1) return SAFE_VERDICT
      j++
      continue
    }
    break
  }

  const sub = rest[j]
  const subArgs = rest.slice(j + 1)
  const subGrantPrefix =
    i === 0 && j === 0 && sub && !sub.startsWith('-') ? (['gh', group, sub] as const) : null

  if (group === 'search') {
    if (!sub || ['code', 'issues', 'prs', 'repos', 'commits'].includes(sub)) {
      return SAFE_VERDICT
    }
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh search ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'auth') {
    if (sub === 'status' && !isGhAuthShowTokenFlag(subArgs)) {
      return SAFE_VERDICT
    }
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteIrreversible', {
        command: `gh auth ${sub ?? ''}`.trim(),
      }),
      grantPrefix: null,
    }
  }
  if (group === 'pr') {
    if (sub === 'merge' || sub === 'close') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: `gh pr ${sub}` }),
        grantPrefix: null,
      }
    }
    if (
      !sub ||
      [
        'view',
        'list',
        'ls',
        'status',
        'checks',
        'diff',
        'ready',
        'create',
        'edit',
        'comment',
        'reopen',
      ].includes(sub)
    ) {
      return SAFE_VERDICT
    }
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh pr ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'issue') {
    if (sub === 'delete' || sub === 'close') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: `gh issue ${sub}` }),
        grantPrefix: null,
      }
    }
    if (
      !sub ||
      ['view', 'list', 'ls', 'status', 'create', 'edit', 'comment', 'reopen'].includes(sub)
    ) {
      return SAFE_VERDICT
    }
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh issue ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'repo') {
    if (sub === 'delete' || sub === 'archive') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: `gh repo ${sub}` }),
        grantPrefix: null,
      }
    }
    if (!sub || ['view', 'list', 'ls', 'clone'].includes(sub)) return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh repo ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'release') {
    if (sub === 'delete' || sub === 'delete-asset' || sub === 'create') {
      return {
        safe: false,
        risk: sub === 'create' ? 'risky' : 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: `gh release ${sub}` }),
        grantPrefix: null,
      }
    }
    if (!sub || ['view', 'list', 'ls', 'download'].includes(sub)) return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh release ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'secret' || group === 'variable') {
    if (sub === 'list' || sub === 'ls') return SAFE_VERDICT
    return {
      safe: false,
      risk: sub === 'delete' || sub === 'remove' ? 'destructive' : 'risky',
      reason: t('antigravity.auto.reason.remoteIrreversible', {
        command: `gh ${group} ${sub ?? ''}`.trim(),
      }),
      grantPrefix: null,
    }
  }
  if (group === 'run' || group === 'workflow') {
    if (group === 'run' && sub === 'delete') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: 'gh run delete' }),
        grantPrefix: null,
      }
    }
    if (!sub || ['list', 'ls', 'view', 'watch'].includes(sub)) return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh ${group} ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'label') {
    if (sub === 'delete') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: 'gh label delete' }),
        grantPrefix: null,
      }
    }
    if (!sub || sub === 'list' || sub === 'ls') return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh label ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'gist') {
    if (sub === 'delete') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: 'gh gist delete' }),
        grantPrefix: null,
      }
    }
    if (!sub || ['list', 'ls', 'view'].includes(sub)) return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh gist ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'project') {
    if (sub === 'delete' || sub === 'close' || sub === 'field-delete' || sub === 'item-delete') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: `gh project ${sub}` }),
        grantPrefix: null,
      }
    }
    if (!sub || ['list', 'ls', 'view', 'field-list', 'item-list'].includes(sub)) {
      return SAFE_VERDICT
    }
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh project ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'cache') {
    if (sub === 'delete') {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteIrreversible', { command: 'gh cache delete' }),
        grantPrefix: null,
      }
    }
    if (!sub || sub === 'list' || sub === 'ls') return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh cache ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'ruleset' || group === 'rs') {
    if (!sub || ['list', 'ls', 'view', 'check'].includes(sub)) return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh ${group} ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  if (group === 'org') {
    if (!sub || sub === 'list' || sub === 'ls') return SAFE_VERDICT
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: `gh org ${sub}` }),
      grantPrefix: subGrantPrefix,
    }
  }
  return {
    safe: false,
    risk: 'risky',
    reason: t('antigravity.auto.reason.remoteWrite', { command: `gh ${group}` }),
    grantPrefix: i === 0 ? ['gh', group] : null,
  }
}

function evaluateFindCommand(args: readonly string[]): CommandVerdict {
  if (args.includes('-delete')) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.deleteFiles'),
      grantPrefix: null,
    }
  }
  if (
    args.some((a) =>
      ['-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(a),
    )
  ) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.opaqueCommand', { command: 'find -exec' }),
      grantPrefix: null,
    }
  }
  return SAFE_VERDICT
}

function evaluateAwkCommand(args: readonly string[], ctx: AgyEvalContext): CommandVerdict {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  if (awkWrites(args)) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.opaqueCommand', { command: 'awk' }),
      grantPrefix: null,
    }
  }
  let endOfOptions = false
  let expectFieldSep = false
  for (const arg of args) {
    if (expectFieldSep) {
      expectFieldSep = false
      continue
    }
    if (!endOfOptions && arg === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && arg.startsWith('-') && arg !== '-') {
      if (arg === '-F' || arg === '--field-separator') {
        expectFieldSep = true
        continue
      }
      if (arg.startsWith('-F') || arg.startsWith('--field-separator=')) {
        continue
      }
      if (
        /^--(?:file|include|load|exec)(?:=|$)/.test(arg) ||
        (!arg.startsWith('--') &&
          !arg.startsWith('-v') &&
          !arg.startsWith('-e') &&
          /[filEW]/.test(arg.slice(1)))
      ) {
        return {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.opaqueCommand', { command: 'awk' }),
          grantPrefix: null,
        }
      }
    }
    if (/\bsystem\s*\(|\bgetline\b|[|>]/.test(arg)) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.opaqueCommand', { command: 'awk' }),
        grantPrefix: null,
      }
    }
    if (
      !arg.startsWith('-') &&
      isSensitiveReadPath(arg, ctx.cwd, platform, home, workspaceOf(ctx))
    ) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.sensitiveRead', { target: arg }),
        grantPrefix: null,
      }
    }
  }
  return SAFE_VERDICT
}

function evaluateSedCommand(args: readonly string[], ctx: AgyEvalContext): CommandVerdict {
  if (args.length === 1 && (args[0] === '--version' || args[0] === '--help')) {
    return SAFE_VERDICT
  }
  const parsed = parseSedArgs(args)
  if (parsed.hasFileFlag || parsed.unknownFlag || parsed.scripts.length === 0) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.opaqueCommand', { command: 'sed' }),
      grantPrefix: null,
    }
  }
  const scriptReadFiles: string[] = []
  for (const script of parsed.scripts) {
    const inspected = inspectSedScript(script)
    if (inspected.unsafe) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.opaqueCommand', { command: 'sed' }),
        grantPrefix: null,
      }
    }
    scriptReadFiles.push(...inspected.readFiles)
  }
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  if (parsed.inPlace) {
    if (parsed.files.length === 0) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.opaqueCommand', { command: 'sed' }),
        grantPrefix: null,
      }
    }
    for (const candidate of [...parsed.files, ...parsed.ambiguousInPlaceArgs]) {
      const sensitive = isSensitiveWritePath(
        candidate,
        ctx.cwd,
        platform,
        home,
        ctx.agentHome,
        workspaceOf(ctx),
      )
      if (sensitive.sensitive) {
        return {
          safe: false,
          risk: 'destructive',
          reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
          grantPrefix: null,
        }
      }
      if (!isInSafeWriteArea(candidate, ctx)) {
        return {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.outsideWrite', { target: candidate }),
          grantPrefix: null,
        }
      }
    }
  }
  for (const candidate of [...parsed.files, ...scriptReadFiles]) {
    if (candidate === '-') continue
    const canonical = canonicalizePathSync(candidate, ctx.cwd, platform, home)
    if (
      canonical === null ||
      isSensitiveReadPath(candidate, ctx.cwd, platform, home, workspaceOf(ctx))
    ) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.sensitiveRead', { target: candidate }),
        grantPrefix: null,
      }
    }
  }
  return SAFE_VERDICT
}

function evaluateFileMutationCommand(
  head: string,
  args: readonly string[],
  ctx: AgyEvalContext,
): CommandVerdict {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const paths = args.filter((a) => !a.startsWith('-'))
  if (paths.length === 0) return SAFE_VERDICT

  if (head === 'mv') {
    // 移走核心文件等同于破坏核心文件。
    for (const src of paths.slice(0, -1)) {
      if (isCoreProjectPath(src, ctx.cwd, platform, home, workspaceOf(ctx))) {
        return {
          safe: false,
          risk: 'destructive',
          reason: t('antigravity.auto.reason.moveCore', { target: src }),
          grantPrefix: null,
        }
      }
      if (isSensitiveReadPath(src, ctx.cwd, platform, home, workspaceOf(ctx))) {
        return {
          safe: false,
          risk: 'destructive',
          reason: t('antigravity.auto.reason.sensitiveWrite', { target: src }),
          grantPrefix: null,
        }
      }
    }
  }

  if (head === 'cp') {
    for (const src of paths.slice(0, -1)) {
      if (isSensitiveReadPath(src, ctx.cwd, platform, home, workspaceOf(ctx))) {
        return {
          safe: false,
          risk: 'destructive',
          reason: t('antigravity.auto.reason.sensitiveRead', { target: src }),
          grantPrefix: null,
        }
      }
    }
  }

  const writeTargets =
    head === 'mv' || head === 'cp' || head === 'ln' || head === 'install' ? paths.slice(-1) : paths
  for (const target of writeTargets) {
    const sensitive = isSensitiveWritePath(
      target,
      ctx.cwd,
      platform,
      home,
      ctx.agentHome,
      workspaceOf(ctx),
    )
    if (sensitive.sensitive) {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
        grantPrefix: null,
      }
    }
    if (!isInSafeWriteArea(target, ctx)) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.outsideWrite', { target }),
        grantPrefix: null,
      }
    }
  }
  return SAFE_VERDICT
}

function evaluateRsyncCommand(args: readonly string[]): CommandVerdict {
  if (args.some((a) => /^--(?:del|remove-)/.test(a))) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.deleteFiles'),
      grantPrefix: null,
    }
  }
  if (args.some((a) => /^--(?:rsh|rsync-path)|^-[A-Za-z]*e/.test(a))) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.opaqueCommand', { command: 'rsync' }),
      grantPrefix: null,
    }
  }
  return SAFE_VERDICT
}

function evaluateTarCommand(args: readonly string[]): CommandVerdict {
  if (args.some((a) => a.startsWith('--remove-files'))) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.deleteFiles'),
      grantPrefix: null,
    }
  }
  if (
    args.some(
      (a, i) =>
        /^--(?:use-compress|to-command|info-script|new-volume-script|checkpoint-action|rsh-command|rmt-command)/.test(
          a,
        ) ||
        ((i === 0 || /^-[^-]/.test(a)) && /^-?[A-Za-z]*[IF]/.test(a)),
    )
  ) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.opaqueCommand', { command: 'tar' }),
      grantPrefix: null,
    }
  }
  return SAFE_VERDICT
}

/** What the value of a curl or wget option means to the policy. */
type NetworkFlagRole =
  | 'method'
  | 'body'
  | 'form'
  | 'urlencoded'
  | 'upload'
  | 'sentFile'
  | 'fileOrText'
  | 'fileRef'
  | 'config'
  | 'output'
  | 'outputDir'
  | 'document'
  | 'template'
  | 'scheme'
  | 'program'
  | 'url'
  | 'text'
  | 'none'

function flagRoles(
  groups: ReadonlyArray<readonly [NetworkFlagRole, string]>,
): ReadonlyMap<string, NetworkFlagRole> {
  return new Map(groups.flatMap(([role, names]) => names.split(' ').map((n) => [n, role] as const)))
}

/** An abbreviated option takes the first match, so what reads, writes or sends files comes first. */
function longFlagRole(name: string, roles: ReadonlyMap<string, NetworkFlagRole>): NetworkFlagRole {
  const exact = roles.get(name)
  if (exact) return exact
  if (name === '') return 'none'
  for (const [flag, role] of roles) if (flag.startsWith(name)) return role
  return 'none'
}

const CURL_LONG_FLAGS = flagRoles([
  ['method', 'request'],
  ['fileOrText', 'data data-ascii data-binary json'],
  ['body', 'data-raw form-string'],
  ['urlencoded', 'data-urlencode'],
  ['form', 'form'],
  ['upload', 'upload-file'],
  ['sentFile', 'etag-compare'],
  ['output', 'cookie-jar dump-header trace trace-ascii stderr libcurl etag-save hsts alt-svc'],
  ['document', 'output'],
  ['outputDir', 'output-dir'],
  ['config', 'config'],
  ['template', 'write-out'],
  ['fileRef', 'header proxy-header url-query variable'],
  ['scheme', 'proto-default'],
  ['url', 'url'],
  [
    'text',
    'abstract-unix-socket aws-sigv4 cacert capath cert cert-type ciphers connect-timeout connect-to continue-at cookie create-file-mode crlfile curves delegation dns-interface dns-ipv4-addr dns-ipv6-addr dns-servers doh-url ech egd-file engine expect100-timeout ftp-account ftp-alternative-to-user ftp-method ftp-port ftp-ssl-ccc-mode happy-eyeballs-timeout-ms haproxy-clientip hostpubmd5 hostpubsha256 interface ip-tos ipfs-gateway keepalive-cnt keepalive-time key key-type krb limit-rate local-port login-options mail-auth mail-from mail-rcpt max-filesize max-redirs max-time netrc-file noproxy oauth2-bearer parallel-max parallel-max-host pass pinnedpubkey preproxy proto proto-redir proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type proxy-ciphers proxy-crlfile proxy-key proxy-key-type proxy-pass proxy-pinnedpubkey proxy-service-name proxy-tls13-ciphers proxy-tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 pubkey quote random-file range rate referer resolve retry retry-delay retry-max-time sasl-authzid service-name socks4 socks4a socks5 socks5-gssapi-service socks5-hostname speed-limit speed-time telnet-option tftp-blksize time-cond tls-max tls13-ciphers tlsauthtype tlspassword tlsuser unix-socket user user-agent vlan-priority',
  ],
  ['none', 'head netrc parallel ftp-ssl'],
])
const CURL_SHORT_FLAGS = flagRoles([
  ['method', 'X'],
  ['fileOrText', 'd'],
  ['form', 'F'],
  ['upload', 'T'],
  ['output', 'c D'],
  ['document', 'o'],
  ['config', 'K'],
  ['template', 'w'],
  ['fileRef', 'H'],
  ['text', 'E C b P m x U Q r e Y y t z u A'],
])

const WGET_LONG_FLAGS = flagRoles([
  ['program', 'execute use-askpass'],
  ['method', 'method'],
  ['body', 'post-data body-data'],
  ['upload', 'post-file body-file'],
  ['output', 'output-file append-output save-cookies rejected-log warc-file hsts-file'],
  ['document', 'output-document'],
  ['outputDir', 'directory-prefix'],
  ['config', 'config input-file'],
  [
    'text',
    'accept accept-regex base bind-address ca-certificate ca-directory certificate certificate-type ciphers compression connect-timeout crl-file cut-dirs default-page dns-timeout domains egd-file exclude-directories exclude-domains follow-tags ftp-password ftp-user header http-password http-user ignore-tags include-directories level limit-rate load-cookies local-encoding max-redirect password pinnedpubkey prefer-family private-key private-key-type progress proxy-password proxy-user quota random-file read-timeout referer regex-type reject reject-regex remote-encoding report-speed restrict-file-names secure-protocol start-pos timeout tries user user-agent wait waitretry',
  ],
  ['none', 'proxy'],
])
const WGET_SHORT_FLAGS = flagRoles([
  ['program', 'e'],
  ['output', 'o a'],
  ['document', 'O'],
  ['outputDir', 'P'],
  ['config', 'i'],
  ['text', 'B t T w Q U l A R D I X'],
])

/** Whether a curl or wget operand may be anything but an `http` or `https` address. */
function isOtherSchemeUrl(raw: string): boolean {
  const url = raw.trim()
  const beforePath = url.split('/', 1)[0]!
  // curl expands braces and brackets anywhere, even in the scheme.
  if (/[{}[\]].*:$/.test(beforePath)) return true
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase()
  if (scheme === undefined || scheme === 'http' || scheme === 'https') return false
  // `host:8080/path` has no scheme.
  return scheme === 'file' || url.startsWith('/', scheme.length + 1)
}

/** The file name a download takes from its address. */
function remoteFileName(url: string): string {
  const bare = url.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '').replace(/[?#].*$/, '')
  const slash = bare.lastIndexOf('/')
  const name = (slash === -1 ? '' : bare.slice(slash + 1)) || 'index.html'
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

function evaluateNetworkCommand(
  head: string,
  args: readonly string[],
  ctx: AgyEvalContext,
): CommandVerdict {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const isCurl = head === 'curl'
  let verdict: CommandVerdict = SAFE_VERDICT

  for (const a of args) {
    if (
      /169\.254\.169\.254|metadata\.google\.internal|metadata\.goog|100\.100\.100\.200/i.test(a)
    ) {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveUrl'),
        grantPrefix: null,
      }
    }
  }

  const recordMethod = (rawMethod: string | undefined): void => {
    if (rawMethod === undefined || rawMethod.trim() === '') {
      verdict = worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.remoteWrite', { command: head }),
        grantPrefix: null,
      })
      return
    }
    const trimmed = rawMethod.trim().toUpperCase()
    if (trimmed === 'DELETE') {
      verdict = worseVerdict(verdict, {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteWrite', {
          command: `${head} ${isCurl ? '-X' : '--method'} DELETE`,
        }),
        grantPrefix: null,
      })
      return
    }
    const upper = rawMethod.toUpperCase()
    if (upper !== 'GET' && upper !== 'HEAD') {
      verdict = worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.remoteWrite', {
          command: `${head} ${isCurl ? '-X' : '--method'} ${trimmed}`,
        }),
        grantPrefix: [head],
      })
    }
  }

  const recordBody = (): void => {
    verdict = worseVerdict(verdict, {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', { command: head }),
      grantPrefix: [head],
    })
  }

  const recordRisk = (risk: 'risky' | 'destructive', reason: string): void => {
    verdict = worseVerdict(verdict, { safe: false, risk, reason, grantPrefix: null })
  }

  const recordOutput = (outFile: string | undefined, dir?: string): void => {
    const own = outFile === undefined ? null : expandLeadingVariable(outFile, ctx)
    if (own === null || own.trim() === '') {
      recordRisk(
        'risky',
        t('antigravity.auto.reason.outsideWrite', { target: outFile ?? dir ?? '' }),
      )
      return
    }
    if (own === '-' || /^\/dev\/(?:null|stdout|stderr)$/.test(own)) return
    const base = dir === undefined ? undefined : expandLeadingVariable(dir, ctx)
    // An unknown folder was already reported for the option that names it.
    if (base === null) return
    const target = base === undefined || /^(?:[/~\\]|[A-Za-z]:)/.test(own) ? own : `${base}/${own}`
    const sensitive = isSensitiveWritePath(
      target,
      ctx.cwd,
      platform,
      home,
      ctx.agentHome,
      workspaceOf(ctx),
    )
    if (sensitive.sensitive) {
      recordRisk(
        'destructive',
        t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
      )
    } else if (!isInSafeWriteArea(target, ctx)) {
      recordRisk('risky', t('antigravity.auto.reason.outsideWrite', { target }))
    }
  }

  /** A file whose content leaves this computer: a protected or unknown one is never granted. */
  const recordSentFile = (file: string): void => {
    if (file === '' || file === '-') return
    const target = expandLeadingVariable(file, ctx)
    if (
      target === null ||
      /[$`*?[\]{}]/.test(target) ||
      canonicalizePathSync(target, ctx.cwd, platform, home) === null ||
      isSensitiveWritePath(target, ctx.cwd, platform, home, ctx.agentHome, workspaceOf(ctx))
        .sensitive
    ) {
      recordRisk('destructive', t('antigravity.auto.reason.sensitiveRead', { target: file }))
    }
  }

  /** A file of options or addresses, judged like a script: only the safe area is trusted. */
  const recordConfig = (file: string | undefined): void => {
    const target = file === undefined ? null : expandLeadingVariable(file, ctx)
    const reason = t('antigravity.auto.reason.sensitiveRead', { target: file ?? '' })
    if (target === null || target === '' || target === '-') {
      recordRisk('risky', reason)
    } else if (isSensitiveReadPath(target, ctx.cwd, platform, home, workspaceOf(ctx))) {
      recordRisk('destructive', reason)
    } else if (!isInSafeWriteArea(target, ctx)) {
      recordRisk('risky', reason)
    }
  }

  const urls: string[] = []
  const documents: (string | undefined)[] = []
  let outputDir: string | undefined
  let remoteName = false

  const recordFlag = (role: NetworkFlagRole, value: string | undefined): void => {
    switch (role) {
      case 'method':
        recordMethod(value)
        break
      case 'body':
        recordBody()
        break
      case 'fileOrText':
        recordBody()
        if (value?.startsWith('@')) recordSentFile(value.slice(1))
        break
      case 'urlencoded': {
        recordBody()
        const file = /^[^=@]*@(.*)$/s.exec(value ?? '')?.[1]
        if (file !== undefined) recordSentFile(file)
        break
      }
      case 'form': {
        recordBody()
        const files = /^[^=]*=?[@<](.*)$/s.exec(value ?? '')?.[1]
        for (const part of files?.split(/[;,]/) ?? []) {
          if (!/^\s*(?:type|filename|headers|encoder)=/i.test(part)) {
            recordSentFile(part.trim().replace(/^"|"$/g, ''))
          }
        }
        break
      }
      case 'upload':
        recordBody()
        if (value !== undefined && value !== '.') recordSentFile(value)
        break
      case 'sentFile':
        if (value !== undefined) recordSentFile(value)
        break
      case 'fileRef': {
        const file = /^[^=@:\s]*@(.*)$/s.exec(value ?? '')?.[1]
        if (file !== undefined) recordSentFile(file)
        break
      }
      case 'config':
        recordConfig(value)
        break
      case 'output':
        recordOutput(value)
        break
      case 'outputDir':
        outputDir = value
        recordOutput(value)
        break
      case 'document':
        documents.push(value)
        break
      case 'template':
        for (const match of (value ?? '').matchAll(/%output\{(?:>>)?([^}]*)\}/g)) {
          recordOutput(match[1])
        }
        break
      case 'scheme':
        if (!/^https?$/i.test(value ?? '')) {
          recordRisk('destructive', t('antigravity.auto.reason.sensitiveUrl'))
        }
        break
      case 'program':
        // Destructive, so that a session grant for the command never covers it.
        recordRisk('destructive', t('antigravity.auto.reason.opaqueCommand', { command: head }))
        break
      case 'url':
        if (value?.startsWith('@')) recordConfig(value.slice(1))
        else if (value !== undefined) urls.push(value)
        break
      case 'text':
      case 'none':
        break
    }
  }

  const longFlags = isCurl ? CURL_LONG_FLAGS : WGET_LONG_FLAGS
  const shortFlags = isCurl ? CURL_SHORT_FLAGS : WGET_SHORT_FLAGS
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') {
      urls.push(...args.slice(i + 1))
      break
    }
    if (!a.startsWith('-') || a === '-') {
      if (a !== '-') urls.push(a)
      continue
    }

    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = a.slice(2, eq === -1 ? undefined : eq)
      const inlineVal = eq === -1 ? undefined : a.slice(eq + 1)
      if (isCurl && name.length > 'remote-'.length && 'remote-name-all'.startsWith(name)) {
        remoteName = true
        continue
      }
      if (!isCurl && name === 'spider') {
        documents.push('-')
        continue
      }
      if (isCurl && name.startsWith('expand-')) {
        // Its value is filled in by curl itself, so where it leads cannot be known here.
        recordRisk('destructive', t('antigravity.auto.reason.complexCommand'))
      }
      const role = longFlagRole(isCurl ? name.replace(/^expand-/, '') : name, longFlags)
      if (role !== 'none') recordFlag(role, eq === -1 ? args[++i] : inlineVal)
      continue
    }

    for (let s = 1; s < a.length; s++) {
      const flag = a[s]!
      const tail = a.slice(s + 1)
      const role = shortFlags.get(flag)
      if (role !== undefined) {
        recordFlag(role, tail.length > 0 ? stripShortFlagEquals(tail) : args[++i])
        break
      }
      if (isCurl && flag === 'O') remoteName = true
      if (tail.startsWith('=')) break
    }
  }

  for (const url of urls) {
    if (isOtherSchemeUrl(url)) {
      recordRisk('destructive', t('antigravity.auto.reason.sensitiveUrl'))
    } else if (/^\s*[$`]/.test(url)) {
      recordRisk('risky', t('antigravity.auto.reason.sensitiveUrl'))
    }
  }
  for (const file of documents) recordOutput(file, isCurl ? outputDir : undefined)
  // Without a name of its own, a download lands in the current folder under the address's name.
  if (isCurl ? remoteName : documents.length === 0) {
    for (const url of urls) recordOutput(`./${remoteFileName(url)}`, outputDir)
  }

  return verdict
}

const PUBLISH_SUBCOMMANDS = new Set([
  'publish',
  'unpublish',
  'deprecate',
  'owner',
  'token',
  'access',
  'adduser',
  'login',
  'logout',
  'dist-tag',
])

function evaluatePackageToolCommand(
  head: string,
  args: readonly string[],
  heredocBody: string | null,
  ctx: AgyEvalContext,
  depth: number,
): CommandVerdict {
  if (head === 'npx' || head === 'pnpx' || head === 'bunx' || head === 'uvx') {
    const idx = args.findIndex(
      (a) => !['--', '-y', '--yes', '-q', '--quiet', '--silent'].includes(a),
    )
    if (idx === -1) return SAFE_VERDICT
    const pkg = args[idx]!.replace(/(.)@[^/]*$/, '$1')
    return evaluateClauseWords([pkg, ...args.slice(idx + 1)], heredocBody, ctx, depth + 1)
  }
  const sub = args.find((a) => !a.startsWith('-'))
  if (!sub) return SAFE_VERDICT
  if (PUBLISH_SUBCOMMANDS.has(sub)) {
    return {
      safe: false,
      risk: sub === 'publish' || sub === 'unpublish' ? 'destructive' : 'risky',
      reason: t('antigravity.auto.reason.remoteIrreversible', { command: `${head} ${sub}` }),
      grantPrefix: null,
    }
  }
  const subIndex = args.indexOf(sub)
  if (
    (head === 'pnpm' || head === 'yarn' || head === 'npm') &&
    (sub === 'exec' || sub === 'dlx' || sub === 'x')
  ) {
    const rest = args.slice(subIndex + 1)
    if (rest.length > 0) return evaluateClauseWords(rest, heredocBody, ctx, depth + 1)
  }
  if ((head === 'uv' || head === 'poetry') && sub === 'run') {
    const rest = args.slice(subIndex + 1)
    if (rest.length > 0) return evaluateClauseWords(rest, heredocBody, ctx, depth + 1)
  }
  return SAFE_VERDICT
}

function evaluateDefaultsCommand(args: readonly string[]): CommandVerdict {
  const sub = args[0]
  if (!sub || sub === 'read' || sub === 'read-type' || sub === 'domains' || sub === 'find') {
    return SAFE_VERDICT
  }
  return {
    safe: false,
    risk: sub === 'delete' ? 'destructive' : 'risky',
    reason: t('antigravity.auto.reason.systemMutation', { command: `defaults ${sub}` }),
    grantPrefix: null,
  }
}

function evaluateBrewCommand(args: readonly string[]): CommandVerdict {
  const sub = args[0]
  if (
    !sub ||
    sub.startsWith('-') ||
    [
      'list',
      'ls',
      'info',
      'search',
      'deps',
      'uses',
      'leaves',
      'outdated',
      'config',
      'doctor',
      'shellenv',
    ].includes(sub)
  ) {
    return SAFE_VERDICT
  }
  if (
    sub === 'uninstall' ||
    sub === 'remove' ||
    sub === 'rm' ||
    sub === 'zap' ||
    sub === 'cleanup'
  ) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.destructiveCommand', { command: `brew ${sub}` }),
      grantPrefix: null,
    }
  }
  return {
    safe: false,
    risk: 'risky',
    reason: t('antigravity.auto.reason.systemMutation', { command: `brew ${sub}` }),
    grantPrefix: ['brew', sub],
  }
}

const INFRA_READONLY = new Set([
  'ps',
  'images',
  'logs',
  'inspect',
  'get',
  'describe',
  'status',
  'list',
  'ls',
  'version',
  'info',
  'plan',
  'whoami',
  'tail',
  'validate',
  'fmt',
  'show',
  'diff',
  'top',
  'events',
  'stats',
])
const INFRA_DESTRUCTIVE = new Set([
  'rm',
  'rmi',
  'prune',
  'delete',
  'destroy',
  'uninstall',
  'down',
  'kill',
])

function evaluateInfraCommand(head: string, args: readonly string[]): CommandVerdict {
  const sub = args.find((a) => !a.startsWith('-'))
  if (!sub || INFRA_READONLY.has(sub)) return SAFE_VERDICT
  if (sub === 'system' && args.includes('prune')) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.destructiveCommand', { command: `${head} system prune` }),
      grantPrefix: null,
    }
  }
  if (sub === 'volume' && args.includes('rm')) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.destructiveCommand', { command: `${head} volume rm` }),
      grantPrefix: null,
    }
  }
  if (INFRA_DESTRUCTIVE.has(sub)) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.destructiveCommand', { command: `${head} ${sub}` }),
      grantPrefix: null,
    }
  }
  if (sub === 'deploy' || sub === 'publish' || sub === 'apply') {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.remoteIrreversible', { command: `${head} ${sub}` }),
      grantPrefix: null,
    }
  }
  return {
    safe: false,
    risk: 'risky',
    reason: t('antigravity.auto.reason.remoteWrite', { command: `${head} ${sub}` }),
    grantPrefix: [head, sub],
  }
}

function evaluateSqliteCommand(args: readonly string[]): CommandVerdict {
  if (args.includes('-readonly')) return SAFE_VERDICT
  const joined = args.join(' ')
  if (/\b(?:DROP|DELETE|UPDATE|INSERT|ALTER|REPLACE|VACUUM|ATTACH)\b/i.test(joined)) {
    return {
      safe: false,
      risk: /\b(?:DROP|DELETE)\b/i.test(joined) ? 'destructive' : 'risky',
      reason: t('antigravity.auto.reason.destructiveCommand', { command: 'sqlite3' }),
      grantPrefix: null,
    }
  }
  return SAFE_VERDICT
}

// ---------------------------------------------------------------------------
// 第三方 MCP 工具与网页 URL 风险评估
// ---------------------------------------------------------------------------

/** 将 MCP 工具名拆分为小写词元（支持 snake_case、kebab-case 与 camelCase）。 */
function tokenizeToolName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/** 从 `mcp_<server>_<tool>` 提取 `<server>` 和 `<tool>`（若无法唯一拆分则将整段作为工具部分）。 */
function splitMcpName(agyName: string): { server: string; tool: string } {
  const rest = agyName.slice('mcp_'.length)
  const sep = rest.indexOf('_')
  if (sep <= 0) return { server: '', tool: rest }
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 1) }
}

/** 后台管理、生产、计费或密钥库类 MCP 服务器名特征：此类服务仅自动放行明确只读工具。 */
const SENSITIVE_MCP_SERVER =
  /(?:^|[-_])(?:admin|prod|production|billing|payment|finance|vault|secrets?)(?:$|[-_])/i

/** 尝试从 ACP toolCall._meta 读取可选的 MCP annotations 注解。 */
function hintsFromToolCall(toolCall: acp.ToolCallUpdate): McpToolHints | undefined {
  const meta = record(toolCall._meta)
  const ann = record(meta?.annotations) ?? record(meta?.mcpAnnotations)
  if (!ann) return undefined
  return {
    ...(typeof ann.readOnlyHint === 'boolean' ? { readOnlyHint: ann.readOnlyHint } : {}),
    ...(typeof ann.destructiveHint === 'boolean' ? { destructiveHint: ann.destructiveHint } : {}),
    ...(typeof ann.idempotentHint === 'boolean' ? { idempotentHint: ann.idempotentHint } : {}),
    ...(typeof ann.openWorldHint === 'boolean' ? { openWorldHint: ann.openWorldHint } : {}),
  }
}

/** 评估外部/第三方 MCP 工具在 Auto 模式下的安全性。 */
function evaluateExternalMcp(
  agyName: string,
  toolCall: acp.ToolCallUpdate,
  ctx: AgyEvalContext,
): AgyAutoDecision {
  const unresolved = ctx.mcp === null
  const { server, tool } = unresolved
    ? { server: '', tool: agyName.slice('mcp_'.length) }
    : (ctx.mcp ?? agyMcpOrigin(toolCall) ?? splitMcpName(agyName))
  const displayLabel = server ? `${server}/${tool}` : agyName
  const tokens = tokenizeToolName(tool)
  const hints = ctx.mcpHints?.get(agyName) ?? hintsFromToolCall(toolCall)

  const hasDestructive =
    hints?.destructiveHint === true || tokens.some((tok) => MCP_DESTRUCTIVE_TOKENS.has(tok))
  if (hasDestructive) {
    return {
      action: 'ask',
      risk: 'destructive',
      reason: t('antigravity.auto.reason.mcpDestructive', { tool: displayLabel }),
      sessionGrant: null,
    }
  }

  if (unresolved) {
    return {
      action: 'ask',
      risk: 'risky',
      reason: t('antigravity.auto.reason.mcpUnknown', { tool: displayLabel }),
      sessionGrant: null,
    }
  }

  const hasSensitive = tokens.some((tok) => MCP_SENSITIVE_TOKENS.has(tok))
  if (hasSensitive) {
    return {
      action: 'ask',
      risk: 'risky',
      reason: t('antigravity.auto.reason.mcpSensitive', { tool: displayLabel }),
      sessionGrant: { kind: 'mcp_tool', tool: agyName, label: displayLabel },
    }
  }

  if (hints?.readOnlyHint === true) {
    return { action: 'allow', source: 'auto' }
  }

  const first = tokens[0]
  if (first !== undefined && MCP_READONLY_TOKENS.has(first)) {
    return { action: 'allow', source: 'auto' }
  }

  // 管理后台/生产/计费类 MCP 服务器的写操作必须经用户确认（可按单工具记住本会话允许）。
  if (SENSITIVE_MCP_SERVER.test(server)) {
    return {
      action: 'ask',
      risk: 'risky',
      reason: t('antigravity.auto.reason.mcpSensitive', { tool: displayLabel }),
      sessionGrant: { kind: 'mcp_tool', tool: agyName, label: displayLabel },
    }
  }

  if (first !== undefined && MCP_REVERSIBLE_TOKENS.has(first)) {
    return { action: 'allow', source: 'auto' }
  }

  return {
    action: 'ask',
    risk: 'risky',
    reason: t('antigravity.auto.reason.mcpUnknown', { tool: displayLabel }),
    sessionGrant: { kind: 'mcp_tool', tool: agyName, label: displayLabel },
  }
}

/** 评估网页读取工具 URL 是否属于公开安全地址。 */
function evaluateWebRead(toolCall: acp.ToolCallUpdate): AgyAutoDecision {
  const name = toolName(toolCall)
  if (name === 'search_web') return { action: 'allow', source: 'auto' }
  const input = record(toolCall.rawInput)
  const rawUrl =
    typeof input?.Url === 'string' ? input.Url : typeof input?.url === 'string' ? input.url : null
  if (!rawUrl) return { action: 'allow', source: 'auto' }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        action: 'ask',
        risk: 'risky',
        reason: t('antigravity.auto.reason.sensitiveUrl'),
        sessionGrant: null,
      }
    }
    if (CLOUD_METADATA_HOSTS.has(parsed.hostname.toLowerCase())) {
      return {
        action: 'ask',
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveUrl'),
        sessionGrant: null,
      }
    }
    return { action: 'allow', source: 'auto' }
  } catch {
    return {
      action: 'ask',
      risk: 'risky',
      reason: t('antigravity.auto.reason.sensitiveUrl'),
      sessionGrant: null,
    }
  }
}

/** 提取文件类工具调用涉及的所有路径。 */
export function extractToolPaths(toolCall: acp.ToolCallUpdate): string[] {
  const paths = new Set<string>()
  for (const loc of toolCall.locations ?? []) {
    if (typeof loc.path === 'string' && loc.path.trim() !== '') paths.add(loc.path)
  }
  const input = record(toolCall.rawInput)
  if (input) {
    for (const key of [
      'Path',
      'TargetFile',
      'AbsolutePath',
      'DirectoryPath',
      'SearchPath',
      'SearchDirectory',
      'path',
    ]) {
      const value = input[key]
      if (typeof value === 'string' && value.trim() !== '') paths.add(value)
    }
  }
  return [...paths]
}

/** 检查当前工具调用是否命中用户在 agy settings.json 中显式配置的 permissions.ask 规则。 */
function matchesUserAskRules(toolCall: acp.ToolCallUpdate, ctx: AgyEvalContext): boolean {
  const rules = ctx.userAskRules
  if (!rules || rules.length === 0) return false
  const name = toolName(toolCall)
  if (!name) return false
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const input = record(toolCall.rawInput)

  if (COMMAND_TOOLS.has(name) || name === TERMINAL_RUN_NAME) {
    const cmd =
      typeof input?.CommandLine === 'string'
        ? input.CommandLine
        : typeof input?.command === 'string'
          ? input.command
          : null
    if (!cmd) return false
    return rules.some(
      (r) =>
        (r.action === 'command' || r.action === 'unsandboxed') && matchesCommandRule(cmd, r.target),
    )
  }
  if (WRITE_TOOLS.has(name)) {
    const paths = extractToolPaths(toolCall)
    return paths.some((p) =>
      rules.some(
        (r) => r.action === 'write_file' && matchesPathRule(p, r.target, ctx.cwd, platform, home),
      ),
    )
  }
  if (READ_TOOLS.has(name)) {
    const paths = extractToolPaths(toolCall)
    return paths.some((p) =>
      rules.some(
        (r) => r.action === 'read_file' && matchesPathRule(p, r.target, ctx.cwd, platform, home),
      ),
    )
  }
  if (WEB_READ_TOOLS.has(name)) {
    const rawUrl =
      typeof input?.Url === 'string' ? input.Url : typeof input?.url === 'string' ? input.url : null
    if (!rawUrl) return false
    return rules.some(
      (r) =>
        (r.action === 'read_url' || r.action === 'execute_url') && matchesUrlRule(rawUrl, r.target),
    )
  }
  const mcpOrigin = agyMcpOrigin(toolCall)
  if (mcpOrigin !== null || name.startsWith('mcp_')) {
    return rules.some((r) => r.action === 'mcp' && matchesMcpRule(name, r.target, mcpOrigin))
  }
  return false
}

// ---------------------------------------------------------------------------
// 统一入口：evaluateAgyPermission
// ---------------------------------------------------------------------------

/**
 * 评估 agy 经 ACP 发来的单次 `session/request_permission` 请求。
 *
 * 1. 全模式白名单（Kettu 内部管理/只读工具与网关说明查询）始终直接放行；
 * 2. 命中本会话用户已点的「本会话总是允许」规则时直接放行；
 * 3. 非 Auto 模式下不自动放行，但对非高危请求仍可提供「本会话总是允许」选项；
 * 4. Auto 模式下优先尊重用户 settings.json 的 `permissions.ask`，其余按文件、命令、网页与 MCP 风险引擎判定。
 */
export function evaluateAgyPermission(
  toolCall: acp.ToolCallUpdate,
  ctx: AgyEvalContext,
): AgyAutoDecision {
  const decision = decideAgyPermission(toolCall, ctx)
  if (ctx.mcp === undefined || decision.action !== 'ask' || !decision.sessionGrant) return decision
  if (isUngrantableMcp(toolCall, ctx)) return { ...decision, sessionGrant: null }
  if (decision.sessionGrant.kind !== 'mcp_tool' || !ctx.mcp) return decision
  return { ...decision, sessionGrant: { ...decision.sessionGrant, tool: mcpGrantKey(ctx.mcp) } }
}

/** Two servers' tools can share a flat name, so a grant is kept by server and tool. */
function mcpGrantKey(mcp: AgyMcpIdentity): string {
  return `${mcp.server}\0${mcp.tool}`
}

/** Whether the call runs an MCP tool without exactly one configured server to grant it on. */
function isUngrantableMcp(toolCall: acp.ToolCallUpdate, ctx: AgyEvalContext): boolean {
  if (ctx.mcp === undefined || ctx.mcp?.configured) return false
  return toolName(toolCall)?.startsWith('mcp_') === true
}

function decideAgyPermission(toolCall: acp.ToolCallUpdate, ctx: AgyEvalContext): AgyAutoDecision {
  const name = toolName(toolCall)
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const allowed = ctx.allowed

  // A name both Kettu and another server may have is neither's to allow.
  if (ctx.mcp === null && name !== null && namesKettuTool(name)) {
    return { action: 'ask', risk: 'risky', sessionGrant: null }
  }

  // 1. 全模式无条件放行（Kettu 预批准只读与内部管理工具、网关查询，严格按 server 隔离）。
  if (name !== null && allowed) {
    const lookup = isAgyGatewayDescribeOnly(toolCall) && allowsKettuGatewayLookup(allowed)
    if (lookup || isAgyMcpAlwaysAllowed(toolCall, allowed)) {
      return { action: 'allow', source: 'always' }
    }
  }

  // 2. 命中用户在当前会话主动授予的「本会话总是允许」规则。
  if (ctx.sessionGrants && matchesSessionGrant(toolCall, ctx)) {
    return { action: 'allow', source: 'session_grant' }
  }

  // 3. 非 Auto 模式：不替用户自动批准，但计算风险等级与可用的「本会话总是允许」选项。
  if (!ctx.autoMode) {
    return evaluateAskMetadata(toolCall, ctx)
  }

  // 4. Auto 模式下，若命中用户自己在 agy settings.json 中配置的 permissions.ask，绝不绕过。
  if (matchesUserAskRules(toolCall, ctx)) {
    const meta = evaluateAskMetadata(toolCall, ctx)
    return {
      action: 'ask',
      risk: meta.action === 'ask' ? meta.risk : 'risky',
      reason: t('antigravity.auto.reason.userRule'),
      sessionGrant: meta.action === 'ask' ? meta.sessionGrant : null,
    }
  }

  if (name === null) {
    return { action: 'ask', risk: 'risky', sessionGrant: null }
  }

  // 5. Kettu 内置 MCP 工具（已解包时严格校验 origin.server === 'kettu'，防止第三方下划线服务名伪造）。
  const ownTool = agyOwnKettuToolName(toolCall)
  if (ownTool !== null) {
    if (isAgyMcpAutoAllowed(toolCall, allowed)) {
      return { action: 'allow', source: 'auto' }
    }
    if (ownTool === 'terminal_run' && name === TERMINAL_RUN_NAME && allowed?.hasKettu) {
      const command = record(toolCall.rawInput)?.command
      if (typeof command !== 'string' || command.trim() === '') {
        return { action: 'ask', risk: 'risky', sessionGrant: null }
      }
      const verdict = evaluateAgyCommand(command, ctx)
      if (verdict.safe) return { action: 'allow', source: 'auto' }
      return {
        action: 'ask',
        risk: verdict.risk,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
        sessionGrant: verdict.grantPrefix
          ? {
              kind: 'command_prefix',
              prefix: verdict.grantPrefix,
              display: verdict.grantPrefix.join(' '),
            }
          : null,
      }
    }
    if (name === DELETE_ARTIFACT_NAME) {
      return {
        action: 'ask',
        risk: 'destructive',
        reason: t('antigravity.auto.reason.deleteArtifact'),
        sessionGrant: null,
      }
    }
    if (name === TERMINAL_INPUT_NAME) {
      return {
        action: 'ask',
        risk: 'risky',
        reason: t('antigravity.auto.reason.terminalInput'),
        sessionGrant: null,
      }
    }
    if (name.startsWith(COMPUTER_PREFIX)) {
      return {
        action: 'ask',
        risk: 'risky',
        reason: t('antigravity.auto.reason.computerControl'),
        sessionGrant: null,
      }
    }
    if (name === WRITE_ARTIFACT_DATA_NAME) {
      return {
        action: 'ask',
        risk: 'risky',
        reason: t('antigravity.auto.reason.writeArtifactData'),
        sessionGrant: { kind: 'mcp_tool', tool: name, label: ownTool },
      }
    }
    return { action: 'ask', risk: 'risky', sessionGrant: null }
  }

  // 6. 第三方 / 插件 MCP 工具。
  if (agyMcpOrigin(toolCall) !== null || name.startsWith('mcp_')) {
    return evaluateExternalMcp(name, toolCall, ctx)
  }

  // 7. 删除类工具：一律 destructive 拦截，绝不提供本会话允许。
  if (DELETE_TOOLS.has(name) || toolCall.kind === 'delete') {
    const paths = extractToolPaths(toolCall)
    const core = paths.find((p) => isCoreProjectPath(p, ctx.cwd, platform, home))
    return {
      action: 'ask',
      risk: 'destructive',
      reason: core
        ? t('antigravity.auto.reason.deleteCore', { target: core })
        : t('antigravity.auto.reason.deleteFiles'),
      sessionGrant: null,
    }
  }

  // 8. 文件读取 / 搜索工具与纯交互提问工具。
  if (name === 'ask_question') {
    return { action: 'allow', source: 'auto' }
  }
  if (READ_TOOLS.has(name)) {
    const paths = extractToolPaths(toolCall)
    for (const p of paths) {
      const canonical = canonicalizePathSync(p, ctx.cwd, platform, home)
      if (canonical === null) {
        return { action: 'ask', risk: 'risky', sessionGrant: null }
      }
      if (isSensitiveReadPath(p, ctx.cwd, platform, home)) {
        return {
          action: 'ask',
          risk: 'risky',
          reason: t('antigravity.auto.reason.sensitiveRead', { target: p }),
          sessionGrant: null,
        }
      }
    }
    return { action: 'allow', source: 'auto' }
  }

  // 9. 文件编辑 / 写入工具。
  if (WRITE_TOOLS.has(name)) {
    const paths = extractToolPaths(toolCall)
    if (paths.length === 0) {
      return { action: 'ask', risk: 'risky', sessionGrant: null }
    }
    const canonicalHome = canonicalizePathSync(home, null, platform, home) ?? home
    const resolvedTargets: { raw: string; canonical: string }[] = []
    for (const p of paths) {
      const sensitive = isSensitiveWritePath(p, ctx.cwd, platform, home, ctx.agentHome)
      if (sensitive.sensitive) {
        return {
          action: 'ask',
          risk: 'destructive',
          reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
          sessionGrant: null,
        }
      }
      const canonical = canonicalizePathSync(p, ctx.cwd, platform, home)
      if (canonical === null) {
        return { action: 'ask', risk: 'risky', sessionGrant: null }
      }
      resolvedTargets.push({ raw: p, canonical })
    }
    const outside = resolvedTargets.find(({ raw }) => !isInSafeWriteArea(raw, ctx))
    if (outside) {
      const dir = path.posix.dirname(outside.canonical)
      return {
        action: 'ask',
        risk: 'risky',
        reason: t('antigravity.auto.reason.outsideWrite', { target: outside.raw }),
        sessionGrant: {
          kind: 'write_dir',
          dir,
          displayDir: shortenHome(dir, canonicalHome, platform),
        },
      }
    }
    return { action: 'allow', source: 'auto' }
  }

  // 10. 网页读取 / 搜索。
  if (WEB_READ_TOOLS.has(name)) {
    return evaluateWebRead(toolCall)
  }

  // 11. 终端命令执行（run_command）。
  if (COMMAND_TOOLS.has(name) || typeof record(toolCall.rawInput)?.CommandLine === 'string') {
    const command = record(toolCall.rawInput)?.CommandLine
    if (typeof command !== 'string' || command.trim() === '') {
      return { action: 'ask', risk: 'risky', sessionGrant: null }
    }
    const verdict = evaluateAgyCommand(command, ctx)
    if (verdict.safe) return { action: 'allow', source: 'auto' }
    return {
      action: 'ask',
      risk: verdict.risk,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      sessionGrant: verdict.grantPrefix
        ? {
            kind: 'command_prefix',
            prefix: verdict.grantPrefix,
            display: verdict.grantPrefix.join(' '),
          }
        : null,
    }
  }

  // 12. 其他未知工具：保守交由用户审批。
  return { action: 'ask', risk: 'risky', sessionGrant: null }
}

/** 在非 Auto 模式（或命中用户规则）时，评估请求的风险级别和是否可提供「本会话总是允许」。 */
function evaluateAskMetadata(toolCall: acp.ToolCallUpdate, ctx: AgyEvalContext): AgyAutoDecision {
  const name = toolName(toolCall)
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  if (!name) return { action: 'ask', risk: 'risky', sessionGrant: null }

  if (DELETE_TOOLS.has(name) || toolCall.kind === 'delete') {
    return { action: 'ask', risk: 'destructive', sessionGrant: null }
  }
  if (WRITE_TOOLS.has(name)) {
    const paths = extractToolPaths(toolCall)
    const sensitive = paths.find(
      (p) => isSensitiveWritePath(p, ctx.cwd, platform, home, ctx.agentHome).sensitive,
    )
    if (sensitive) {
      const info = isSensitiveWritePath(sensitive, ctx.cwd, platform, home, ctx.agentHome)
      return {
        action: 'ask',
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveWrite', { target: info.label }),
        sessionGrant: null,
      }
    }
    const first = paths[0]
    if (!first) return { action: 'ask', risk: 'safe', sessionGrant: null }
    const canonical = canonicalizePathSync(first, ctx.cwd, platform, home)
    if (canonical === null) {
      return { action: 'ask', risk: 'risky', sessionGrant: null }
    }
    const canonicalHome = canonicalizePathSync(home, null, platform, home) ?? home
    const dir = path.posix.dirname(canonical)
    return {
      action: 'ask',
      risk: isInSafeWriteArea(first, ctx) ? 'safe' : 'risky',
      sessionGrant: {
        kind: 'write_dir',
        dir,
        displayDir: shortenHome(dir, canonicalHome, platform),
      },
    }
  }
  if (COMMAND_TOOLS.has(name) || name === TERMINAL_RUN_NAME) {
    const input = record(toolCall.rawInput)
    const cmd =
      typeof input?.CommandLine === 'string'
        ? input.CommandLine
        : typeof input?.command === 'string'
          ? input.command
          : null
    if (!cmd) return { action: 'ask', risk: 'risky', sessionGrant: null }
    const verdict = evaluateAgyCommand(cmd, ctx)
    if (verdict.safe) {
      const parsed = parseShellCommand(
        cmd,
        ctx.shell ?? (platform === 'win32' ? 'powershell' : 'posix'),
      )
      const single =
        !parsed.unparseable && parsed.clauses.length === 1 && parsed.substitutions.length === 0
          ? parsed.clauses[0]!.words
          : null
      const prefix = single ? safePrefixOf(single) : null
      return {
        action: 'ask',
        risk: 'safe',
        sessionGrant: prefix ? { kind: 'command_prefix', prefix, display: prefix.join(' ') } : null,
      }
    }
    return {
      action: 'ask',
      risk: verdict.risk,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      sessionGrant: verdict.grantPrefix
        ? {
            kind: 'command_prefix',
            prefix: verdict.grantPrefix,
            display: verdict.grantPrefix.join(' '),
          }
        : null,
    }
  }
  const externalOrigin = agyMcpOrigin(toolCall)
  if ((externalOrigin !== null || name.startsWith('mcp_')) && !isAgyOwnKettuTool(toolCall)) {
    const ext = evaluateExternalMcp(name, toolCall, ctx)
    if (ext.action === 'ask') return ext
    const { server, tool } = externalOrigin ?? splitMcpName(name)
    return {
      action: 'ask',
      risk: 'safe',
      sessionGrant: { kind: 'mcp_tool', tool: name, label: server ? `${server}/${tool}` : name },
    }
  }
  return { action: 'ask', risk: 'safe', sessionGrant: null }
}

/** 检查当前请求是否已由本会话授权记忆覆盖（仍严格阻止敏感/高危路径与命令）。 */
function matchesSessionGrant(toolCall: acp.ToolCallUpdate, ctx: AgyEvalContext): boolean {
  const grants = ctx.sessionGrants
  const name = toolName(toolCall)
  if (!grants || !name) return false
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()

  if (isUngrantableMcp(toolCall, ctx)) return false
  if (name.startsWith('mcp_') && grants.allowsMcp(ctx.mcp ? mcpGrantKey(ctx.mcp) : name)) {
    return true
  }
  if (WRITE_TOOLS.has(name)) {
    const paths = extractToolPaths(toolCall)
    if (paths.length === 0) return false
    return paths.every((p) => {
      if (isSensitiveWritePath(p, ctx.cwd, platform, home, ctx.agentHome).sensitive) return false
      const canonical = canonicalizePathSync(p, ctx.cwd, platform, home)
      if (canonical === null) return false
      return grants.allowsWrite(canonical)
    })
  }
  if (COMMAND_TOOLS.has(name) || name === TERMINAL_RUN_NAME) {
    const input = record(toolCall.rawInput)
    const cmd =
      typeof input?.CommandLine === 'string'
        ? input.CommandLine
        : typeof input?.command === 'string'
          ? input.command
          : null
    if (!cmd) return false
    const shell = ctx.shell ?? (platform === 'win32' ? 'powershell' : 'posix')
    if (!matchesCommandGrant(cmd, shell, grants, { singleClauseOnly: true })) return false
    // Even if a command prefix matches, never let destructive commands bypass approval (e.g. git push --force).
    const verdict = evaluateAgyCommand(cmd, ctx)
    return verdict.safe || verdict.risk !== 'destructive'
  }
  return false
}

/** 为单条安全命令提取简洁的本会话授权前缀（例如 `pnpm test` 或 `git status`）。 */
function safePrefixOf(words: readonly string[]): readonly string[] | null {
  const clean = words.filter((w) => !ENV_ASSIGN.test(w))
  if (clean.length === 0) return null
  const head = clean[0]!
  if (/[$`*?[\]]/.test(head)) return null
  const second = clean[1]
  if (second && !second.startsWith('-') && !/[$`*?[\]/\\]/.test(second)) {
    return [head, second]
  }
  return [head]
}

function shortenHome(normalizedDir: string, homeDir: string, platform: Platform): string {
  const normHome = normalizePath(homeDir, null, platform, homeDir)
  if (isInsideDir(normalizedDir, normHome, platform)) {
    const rest = normalizedDir.slice(normHome.length)
    return rest === '' ? '~' : `~${rest}`
  }
  return normalizedDir
}
