// Installing a harness's program such as OpenCode, Claude Code or Codex: by one of its vendor's
// routes (Homebrew, the install script, WinGet or npm), or by downloading the release archive the
// ACP Registry lists; and updating it by the route it was installed with. Every word of a route
// comes from the catalog, so nothing typed reaches a command line and an `npm.cmd` may run through
// cmd.exe.

import path from 'node:path'
import type { AgentInstallMethod, ProgramMethod } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { findCommand, getEnv, type Env, type ListFolder } from './find-command'
import type { ManifestBinarySpec } from './manifest-binary-update'
import { formatCommand, quotePowerShell } from './quote'
import { isVersion } from './versions'

/** One platform's release archive, as the ACP Registry lists it. */
export interface ArchiveEntry {
  /** The file to download; for a bare executable, the program itself. */
  url: string
  /** The file's hash, which some registry entries do not give. */
  sha256?: string
  /** The program inside the archive, as the registry writes it. */
  cmd: string
  /** Arguments the program needs to speak ACP. */
  args?: string[]
  /** The download is the program itself, as sigit's Linux and Windows entries are. */
  bare?: true
}

/**
 * The release archive route. Its version and each platform's file come from the versions Kettu
 * reads at run time, the Registry's or the bundled ones, never from the catalog.
 */
export interface ArchiveRoute {
  /** From the vendor's own release list rather than the registry's, so no update follows it. */
  fromVendor?: true
  /** The oldest version the mapping accepts; the Registry's older ones are not used. */
  minimum?: string
}

/**
 * Where a vendor's official installer reads the program's newest release version, for a copy
 * installed by its install script or standalone installer rather than npm or Homebrew.
 */
export interface ProgramVersionCheck {
  /** HTTPS endpoints tried in order for this platform, architecture and optional release channel; empty when unsupported. */
  urls(platform: Platform, arch: string, channel?: string): readonly string[]
  /** Extracts the newest semver version from the response body, or null when unreadable. */
  parse(body: string): string | null
}

/** A harness's install routes, from its vendor's documentation or the registry. */
export interface BinaryInstalls {
  /** The Homebrew formula. */
  brew?: string
  /** The Homebrew cask, in place of a formula. */
  brewCask?: string
  /** The install script's URL, piped to `scriptShell` (bash when not given). */
  script?: string
  /** The Windows PowerShell install script's URL, run through pwsh or Windows PowerShell. */
  scriptWin?: string
  scriptShell?: 'bash' | 'sh'
  /** Constant arguments passed to the script through the shell's stdin mode. */
  scriptArgs?: string[]
  /** The folder the script installs into, from the home directory. */
  scriptBin?: string[]
  /** Where the script keeps the program it installs, from the home directory, which tells it apart. */
  scriptHome?: string[]
  /** Where the Windows installer keeps the program, from the home directory, when different. */
  scriptHomeWin?: string[]
  /**
   * Additional home-relative folders that hold a standalone/script install (e.g. a direct binary
   * placed in `~/.local/bin` or `~/.gemini/bin`).
   */
  scriptExtraHomes?: string[][]
  /**
   * The variables that move the folder the script installs into, whose `bin` holds the program; an
   * update names the program's own folder in the first.
   */
  scriptFolderVariables?: string[]
  /**
   * The script's addresses by region, for a vendor with more than one, which only update a copy
   * the script installed. The script notes its region in `file` of the program's data folder:
   * `home` from the home folder, or the one `variable` names.
   */
  scriptRegions?: {
    variable: string
    home: string[]
    file: string
    scripts: Record<string, { script: string; scriptWin: string }>
  }
  /** What the script takes from its environment, shown with the command. */
  scriptEnv?: Record<string, string>
  /** The program's own update command, for a script install that has one, such as `claude update`. */
  selfUpdate?: string[]
  /**
   * Builds version-pinned self-update arguments (such as `claude install <version>`) so execution
   * installs the exact detected target version rather than drifting to a different channel.
   */
  selfUpdateVersion?(version: string): string[]
  /**
   * The update command only replaces the copy in the script's own folder, so a program found
   * anywhere else gets no update command rather than a second copy.
   */
  selfUpdateScriptOnly?: true
  /** What the update command prints when it fails, for one that exits with 0 even then; global. */
  selfUpdateFailure?: RegExp
  /** Official release version endpoint for standalone/script installs. */
  versionCheck?: ProgramVersionCheck
  /** Direct release-manifest download/update spec for standalone single-binary CLIs. */
  manifestUpdate?: ManifestBinarySpec
  /** The WinGet package id, on Windows. */
  winget?: string
  /** The npm package, installed globally. */
  npm?: string
  /**
   * Optional platform-specific companion npm packages (such as `@openai/codex-win32-x64`) whose
   * native binaries may be hoisted beside the meta-package in `node_modules` or inside pnpm's
   * `.pnpm` store, so install-method detection still recognizes them as installs of `npm`.
   */
  npmPlatformPackages?: readonly string[]
  /**
   * Not every version of the npm package brings a native executable on Windows: older ones only
   * have a `.cmd` shim for a JS script. Windows therefore offers no npm install, and an npm update
   * only for a copy that runs as an `.exe`; `npm` still recognizes and uninstalls the others.
   */
  npmUnsupportedOnWindows?: true
  /**
   * The dist-tag the vendor's install names, such as `prerelease`, which installs and updates take
   * in place of `latest`. Removing and finding the program use the bare package.
   */
  npmTag?: string
  /** The npm route skips the package's install scripts, as the vendor's own command does. */
  ignoreScripts?: true
  archive?: ArchiveRoute
  /** The routes in the vendor's order, the recommended first; archive, Homebrew, script, npm otherwise. */
  order?: AgentInstallMethod['id'][]
}

/** Progress and quiet for a global npm install; the page shows the command without them. */
export const NPM_GLOBAL_FLAGS = [
  '--no-fund',
  '--no-audit',
  '--no-update-notifier',
  '--loglevel=http',
] as const

/** The package at `at`, the vendor's dist-tag by default, or the bare name when there is none. */
function npmSpec(installs: BinaryInstalls, at = installs.npmTag): string {
  return at ? `${installs.npm}@${at}` : (installs.npm ?? '')
}

/** The registry's key for a platform and architecture, such as `darwin-aarch64`. */
export function archiveKey(platform: Platform, arch: string): string {
  const name = platform === 'win32' ? 'windows' : platform
  const machine = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : arch
  return `${name}-${machine}`
}

/** The archive route's own fields, for the install Kettu downloads and extracts itself. */
export interface ArchivePlan {
  version: string
  url: string
  sha256?: string
  cmd: string
  args?: string[]
  bare?: true
  /** The folder that holds the installed program, named when it is still not found afterwards. */
  folder: string
}

export interface InstallPlan extends AgentInstallMethod {
  /** The program and its constant arguments; null while the tool it needs is not found. */
  run: { program: string; args: string[] } | null
  /** The tool found for it: brew, bash, PowerShell or npm. */
  tool: string | null
  archive?: ArchivePlan
  /** Direct release-manifest installation when no shell script route applies (e.g. Windows). */
  manifest?: { spec: ManifestBinarySpec; url: string }
}

export interface PlanContext {
  platform: Platform
  env: Env
  /** npm as the Node.js probe found it. */
  npm: string | null
  /** `<userData>/agents`, where the archive route installs. */
  root: string
  agentId: AgentId
  /** The archive a first install takes on this platform, at the version a start wants. */
  archive?: { version: string; entry: ArchiveEntry } | null
  isExecutable(file: string): Promise<boolean>
  listFolder?: ListFolder
}

/** The file an archive URL names, as the page shows the route. */
export function archiveFileName(url: string): string {
  try {
    const name = new URL(url).pathname.split('/').pop()
    return name ? decodeURIComponent(name) : url
  } catch {
    return url
  }
}

const platformPath = (platform: Platform): typeof path.posix =>
  platform === 'win32' ? path.win32 : path.posix

/** The install script piped to its shell, as `curl -fsSL <url> | bash`. */
function scriptPlan(
  url: string,
  shellName: string,
  shell: string | null,
  curl: string | null,
  platform: Platform,
  args: string[] = [],
  env?: Record<string, string>,
): InstallPlan {
  const curlWords = { command: 'curl', args: ['-fsSL', url] }
  const download = formatCommand(curlWords, platform)
  const invocation = formatCommand(
    { command: shellName, args: args.length ? ['-s', '--', ...args] : [], ...(env ? { env } : {}) },
    platform,
  )
  const pipeline = `${download} | ${invocation}`
  // A download that fails must fail the install, not leave the shell running nothing. bash has
  // pipefail; a plain sh, such as dash before 0.5.12, may not, so it gets the script only once
  // curl succeeded.
  const script =
    shellName === 'bash'
      ? `set -o pipefail; ${pipeline}`
      : `script="$(${download})" && printf '%s\\n' "$script" | ${invocation}`
  return {
    id: 'script',
    label: pipeline,
    command: pipeline,
    available: !!shell && !!curl,
    run: shell && curl ? { program: shell, args: ['-c', script] } : null,
    tool: shell,
  }
}

/** Finds PowerShell on Windows: `pwsh.exe` on PATH, else `powershell.exe` on PATH or built-in 5.1. */
async function findPowerShell(
  ctx: Pick<PlanContext, 'platform' | 'env' | 'isExecutable' | 'listFolder'>,
): Promise<string | null> {
  const onPath = (await findCommand('pwsh.exe', ctx)) ?? (await findCommand('powershell.exe', ctx))
  if (onPath) return onPath
  const root =
    getEnv(ctx.env, 'SystemRoot', 'win32') ?? getEnv(ctx.env, 'windir', 'win32') ?? 'C:\\Windows'
  const fallback = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return (await ctx.isExecutable(fallback)) ? fallback : null
}

/**
 * Builds the PowerShell command that downloads and runs a vendor's Windows `.ps1` installer.
 * Uses only single quotes so Windows argv quoting never mangles the script, runs the downloaded
 * script from a temp file so `$PSCommandPath` is set (scripts like Grok's only exit non-zero on
 * failure when invoked as a file rather than through `irm | iex`), prepends a UTF-8 BOM on
 * Windows PowerShell 5.1 so non-ASCII bytes parse safely on legacy ANSI codepages, and bridges
 * `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` into `[Net.WebRequest]::DefaultWebProxy` for PS 5.1.
 */
function powerShellRunnerScript(url: string, args: readonly string[] = []): string {
  const quotedUrl = `'${url.replace(/'/g, "''")}'`
  const invoke =
    args.length > 0 ? `. $__kettu_tmp ${args.map(quotePowerShell).join(' ')}` : '. $__kettu_tmp'
  return [
    "$ProgressPreference='SilentlyContinue'",
    'try{$__kettu_utf8=New-Object System.Text.UTF8Encoding($false);[Console]::OutputEncoding=$__kettu_utf8;$OutputEncoding=$__kettu_utf8}catch{}',
    '&{' +
      'try{[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12}catch{};' +
      "if($PSVersionTable.PSEdition -ne 'Core'){" +
      '$p=if($env:HTTPS_PROXY){$env:HTTPS_PROXY}elseif($env:HTTP_PROXY){$env:HTTP_PROXY}else{$null};' +
      "$p=if($p){$p.Trim()}else{''};" +
      "$np=if($env:NO_PROXY){$env:NO_PROXY.Trim()}else{''};" +
      "if($p -and $np -ne '*'){" +
      'try{' +
      "if($p -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://'){$p='http://'+$p};" +
      '$u=[Uri]$p;' +
      "if($u.Scheme -eq 'http' -or $u.Scheme -eq 'https'){" +
      '$wp=New-Object Net.WebProxy($u.GetComponents([UriComponents]::SchemeAndServer,[UriFormat]::UriEscaped),$true);' +
      'if($u.UserInfo){' +
      "$c=$u.UserInfo -split ':',2;" +
      "$pw=if($c.Length -gt 1){[Uri]::UnescapeDataString($c[1])}else{''};" +
      '$wp.Credentials=New-Object Net.NetworkCredential([Uri]::UnescapeDataString($c[0]),$pw)' +
      '};' +
      'if($np){' +
      '$bp=@();' +
      "foreach($e in ($np -split '[,;]')){" +
      '$t=$e.Trim();' +
      "if($t -and $t -ne '<local>'){" +
      "$t=$t.TrimStart('.');" +
      "if($t){$bp+='^https?://([^/]+\\.)?'+[regex]::Escape($t).Replace('\\*','.*')+'(:|/|$)'}" +
      '}' +
      '};' +
      'if($bp.Count -gt 0){$wp.BypassList=$bp}' +
      '};' +
      '[Net.WebRequest]::DefaultWebProxy=$wp' +
      '}' +
      '}catch{}' +
      '}' +
      '}' +
      '}',
    "$__kettu_tmp=Join-Path ([IO.Path]::GetTempPath()) ('kettu-install-'+[Guid]::NewGuid().ToString('N')+'.ps1')",
    'try{' +
      `Invoke-WebRequest -Uri ${quotedUrl} -OutFile $__kettu_tmp -UseBasicParsing -ErrorAction Stop;` +
      "&{param($f)if($PSVersionTable.PSEdition -ne 'Core'){$b=[IO.File]::ReadAllBytes($f);if($b.Length -lt 3 -or $b[0] -ne 0xEF -or $b[1] -ne 0xBB -or $b[2] -ne 0xBF){[IO.File]::WriteAllText($f,[Text.Encoding]::UTF8.GetString($b),(New-Object Text.UTF8Encoding($true)))}}} $__kettu_tmp;" +
      `${invoke};` +
      'exit 0' +
      '}finally{' +
      'Remove-Item -LiteralPath $__kettu_tmp -Force -ErrorAction SilentlyContinue' +
      '}',
  ].join(';')
}

/** The Windows PowerShell install script, shown as `irm <url> | iex` and run via PowerShell. */
function powerShellScriptPlan(
  url: string,
  powershell: string | null,
  args: readonly string[] = [],
): InstallPlan {
  const quoted = quotePowerShell(url)
  const display =
    args.length > 0
      ? `& ([scriptblock]::Create((irm ${quoted}))) ${args.map(quotePowerShell).join(' ')}`
      : `irm ${quoted} | iex`
  return {
    id: 'script',
    label: display,
    command: display,
    available: !!powershell,
    run: powershell
      ? {
          program: powershell,
          args: [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            powerShellRunnerScript(url, args),
          ],
        }
      : null,
    tool: powershell,
  }
}

/**
 * The routes in the order Kettu prefers; the archive comes first when the registry ships one
 * for this platform, then Homebrew and the script on macOS and Linux (or the Windows script /
 * manifest installer and WinGet on Windows), then npm.
 */
export async function installPlans(
  installs: BinaryInstalls,
  ctx: PlanContext,
): Promise<InstallPlan[]> {
  const { platform } = ctx
  const plans: InstallPlan[] = []
  const release = installs.archive ? ctx.archive : null
  if (release) {
    const { entry } = release
    const p = platformPath(platform)
    const folder = p.join(ctx.root, ctx.agentId, release.version, p.dirname(entry.cmd))
    plans.push({
      id: 'archive',
      label: archiveFileName(entry.url),
      command: entry.url,
      available: true,
      run: null,
      tool: null,
      archive: {
        version: release.version,
        url: entry.url,
        ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
        cmd: entry.cmd,
        ...(entry.args ? { args: entry.args } : {}),
        ...(entry.bare ? { bare: true as const } : {}),
        folder,
      },
    })
  }
  const brewName = installs.brewCask ?? installs.brew
  if ((platform === 'darwin' || platform === 'linux') && (brewName || installs.script)) {
    const shellName = installs.scriptShell ?? 'bash'
    const [brew, shell, curl] = await Promise.all(
      ['brew', shellName, 'curl'].map((name) => findCommand(name, ctx)),
    )
    // Casks are macOS only.
    if (brewName && !(installs.brewCask && platform !== 'darwin')) {
      const brewArgs = ['install', ...(installs.brewCask ? ['--cask'] : []), brewName]
      const command = formatCommand({ command: 'brew', args: brewArgs }, platform)
      plans.push({
        id: 'brew',
        label: command,
        command,
        available: !!brew,
        run: brew ? { program: brew, args: brewArgs } : null,
        tool: brew ?? null,
      })
    }
    if (installs.script) {
      plans.push(scriptPlan(installs.script, shellName, shell, curl, platform, installs.scriptArgs))
    }
  }
  if (platform === 'win32' && installs.manifestUpdate) {
    const manifestUrl = installs.manifestUpdate.urls(platform, process.arch)[0]
    if (manifestUrl) {
      plans.push({
        id: 'script',
        label: archiveFileName(manifestUrl),
        command: manifestUrl,
        available: true,
        run: null,
        tool: null,
        manifest: { spec: installs.manifestUpdate, url: manifestUrl },
      })
    }
  } else if (platform === 'win32' && installs.scriptWin) {
    const powershell = await findPowerShell(ctx)
    plans.push(powerShellScriptPlan(installs.scriptWin, powershell))
  }
  if (platform === 'win32' && installs.winget) {
    const winget = await findCommand('winget', ctx)
    const words = ['install', '--id', installs.winget, '-e']
    const command = formatCommand({ command: 'winget', args: words }, platform)
    plans.push({
      id: 'winget',
      label: command,
      command,
      available: !!winget,
      // Nothing may stop to ask: the install runs without a terminal.
      run: winget ? { program: winget, args: [...words, '--disable-interactivity'] } : null,
      tool: winget ?? null,
    })
  }
  if (installs.npm && !(platform === 'win32' && installs.npmUnsupportedOnWindows)) {
    const npmArgs = [
      'install',
      '-g',
      ...(installs.ignoreScripts ? ['--ignore-scripts'] : []),
      npmSpec(installs),
    ]
    const command = formatCommand({ command: 'npm', args: npmArgs }, platform)
    plans.push({
      id: 'npm',
      label: command,
      command,
      available: !!ctx.npm,
      run: ctx.npm ? { program: ctx.npm, args: [...npmArgs, ...NPM_GLOBAL_FLAGS] } : null,
      tool: ctx.npm,
    })
  }
  const order = installs.order
  if (!order) return plans
  const rank = (plan: InstallPlan): number => {
    const index = order.indexOf(plan.id)
    return index < 0 ? order.length : index
  }
  return plans.toSorted((a, b) => rank(a) - rank(b))
}

/**
 * The folder a route installs the agent's program into, named when it is still not found on
 * PATH afterwards. `npmPrefix` is `npm prefix -g`, asked only for the npm route.
 */
export async function installedFolder(
  plan: InstallPlan,
  installs: BinaryInstalls,
  ctx: { platform: Platform; home: string; npmPrefix(): Promise<string | null> },
): Promise<string | null> {
  const npmPrefix = plan.id === 'npm' ? await ctx.npmPrefix() : null
  return routeFolder(plan, installs, { ...ctx, npmPrefix })
}

/**
 * The folder a route puts the program into, as far as Kettu can tell before it runs; `npmPrefix`
 * is npm's global prefix, which only the npm route needs.
 */
export function routeFolder(
  plan: InstallPlan,
  installs: BinaryInstalls,
  ctx: { platform: Platform; home: string; npmPrefix: string | null },
): string | null {
  const p = platformPath(ctx.platform)
  switch (plan.id) {
    case 'archive':
      return plan.archive?.folder ?? null
    case 'brew':
      // Formulas link their programs beside brew itself, into `<prefix>/bin`.
      return plan.tool ? p.dirname(plan.tool) : null
    case 'script': {
      const folder =
        ctx.platform === 'win32'
          ? (installs.scriptHomeWin ?? installs.scriptBin)
          : installs.scriptBin
      return folder ? p.join(ctx.home, ...folder) : null
    }
    case 'npm':
      if (!ctx.npmPrefix) return null
      // npm links global programs into the prefix itself on Windows, and into its bin elsewhere.
      return ctx.platform === 'win32' ? ctx.npmPrefix : p.join(ctx.npmPrefix, 'bin')
    case 'winget':
      return null
  }
}

const BREW_CASK_VARIANT = /^[a-z0-9][a-z0-9._+-]*$/i

/**
 * The Homebrew cask token `realPath` belongs to when it lives under `/Caskroom/<cask>/`, matching
 * `installs.brewCask` or one of its channel/versioned variants (`<cask>@<variant>`, such as
 * `claude-code@latest`). Preserves any tap prefix declared on `installs.brewCask`.
 */
export function brewCaskOf(
  installs: Pick<BinaryInstalls, 'brewCask'>,
  realPath: string,
  platform: Platform,
): string | null {
  if (platform === 'win32' || !installs.brewCask) return null
  const slash = installs.brewCask.lastIndexOf('/')
  const tapPrefix = slash >= 0 ? installs.brewCask.slice(0, slash + 1) : ''
  const baseToken = slash >= 0 ? installs.brewCask.slice(slash + 1) : installs.brewCask
  if (!baseToken) return null
  const marker = '/Caskroom/'
  const at = realPath.lastIndexOf(marker)
  if (at < 0) return null
  const rest = realPath.slice(at + marker.length)
  const nextSlash = rest.indexOf('/')
  if (nextSlash <= 0) return null
  const token = rest.slice(0, nextSlash)
  if (token === baseToken) return `${tapPrefix}${token}`
  if (
    token.startsWith(`${baseToken}@`) &&
    BREW_CASK_VARIANT.test(token.slice(baseToken.length + 1))
  ) {
    return `${tapPrefix}${token}`
  }
  return null
}

/**
 * How the program at `realPath`, the file its command resolves to, was installed, told by where
 * it lives; null when Kettu cannot tell, as for a copy the user built or moved themselves.
 */
export function installMethodOf(
  installs: BinaryInstalls,
  realPath: string,
  ctx: {
    platform: Platform
    home: string
    xdgDataHome?: string
    /** The folders the environment has the install script use instead. */
    scriptFolders?: readonly string[]
  },
): ProgramMethod | null {
  const p = platformPath(ctx.platform)
  const file = ctx.platform === 'win32' ? realPath.toLowerCase().replaceAll('\\', '/') : realPath
  const under = (folder: string): boolean => {
    const base = ctx.platform === 'win32' ? folder.toLowerCase().replaceAll('\\', '/') : folder
    return file.startsWith(base.endsWith('/') ? base : `${base}/`)
  }
  // A formula's keg is named for it, which tells OpenCode 2's formula from OpenCode 1's. One that
  // bundles the npm package keeps it in its own `lib/node_modules`, which npm must not touch.
  const formula = installs.brew?.split('/').pop()
  if (formula && file.includes(`/Cellar/${formula}/`)) return 'brew'
  const global = packageGlobalInstallOf(installs, realPath, ctx.platform)
  // A package manager's global store (pnpm/yarn/bun, or Unix npm `<prefix>/lib/node_modules`)
  // always beats script folders, including a pnpm global store nested under ~/.local/bin.
  // Non-global node_modules trees (and Windows app-managed homes like ~/.pi/agent/install) yield
  // to dedicated scriptHome folders, while still taking precedence over generic scriptExtraHomes.
  if (
    global &&
    (global.manager === 'pnpm' ||
      global.manager === 'yarn' ||
      global.manager === 'bun' ||
      (ctx.platform !== 'win32' && global.dir !== null))
  ) {
    return global.manager
  }
  const scriptHome =
    ctx.platform === 'win32' ? (installs.scriptHomeWin ?? installs.scriptHome) : installs.scriptHome
  if (scriptHome && under(p.join(ctx.home, ...scriptHome))) return 'script'
  if (ctx.scriptFolders?.some(under)) return 'script'
  // Official Unix installers using ~/.local/share/<app> follow XDG_DATA_HOME when set.
  if (
    ctx.platform !== 'win32' &&
    ctx.xdgDataHome &&
    installs.scriptHome &&
    installs.scriptHome[0] === '.local' &&
    installs.scriptHome[1] === 'share' &&
    installs.scriptHome.length > 2 &&
    under(p.join(ctx.xdgDataHome, ...installs.scriptHome.slice(2)))
  ) {
    return 'script'
  }
  if (brewCaskOf(installs, file, ctx.platform)) return 'brew'
  if (installs.winget && file.includes('/winget/')) return 'winget'
  if (global) return global.manager
  if (installs.scriptExtraHomes?.some((folder) => under(p.join(ctx.home, ...folder)))) {
    return 'script'
  }
  return null
}

/** A package manager whose global installs Kettu tells apart. */
export type PackageManager = Extract<ProgramMethod, 'npm' | 'pnpm' | 'bun' | 'yarn'>

/** A program a package manager installed globally, and the folder its commands name. */
export interface GlobalInstall {
  manager: PackageManager
  /**
   * npm's prefix, pnpm's global dir, yarn's global folder or bun's `BUN_INSTALL` folder; null for
   * a copy installed outside a global folder Kettu recognizes, as into a project.
   */
  dir: string | null
  /** The project a copy npm installed outside its global folder is in. */
  project?: string
}

/**
 * The global install `file`, a file of the npm package `npmPackage`, lies in, told by the folders
 * above the package: bun's `install/global`, yarn's `global` folder, pnpm's `global/<layout>`, or
 * else npm's prefix. Null when the file is not in the package.
 */
export function globalInstallOf(
  file: string,
  npmPackage: string,
  platform: Platform,
): GlobalInstall | null {
  const windows = platform === 'win32'
  const slashed = windows ? file.replaceAll('\\', '/') : file
  const folded = windows ? slashed.toLowerCase() : slashed
  const marker = `/node_modules/${windows ? npmPackage.toLowerCase() : npmPackage}/`
  const at = folded.lastIndexOf(marker)
  if (at <= 0) return null
  const above = folded.slice(0, at)
  // The original spelling, with the platform's own separators.
  const original = (end: number): string => file.slice(0, end)
  if (above.endsWith('/install/global')) {
    return { manager: 'bun', dir: original(at - '/install/global'.length) }
  }
  // `~/.config/yarn/global`, or `%LOCALAPPDATA%\Yarn\Data\global` on Windows.
  if (/\/yarn(?:\/data)?\/global$/i.test(above)) return { manager: 'yarn', dir: original(at) }
  // pnpm keeps global packages under `<global-dir>/5` until pnpm 10 and `<global-dir>/v11/<hash>`
  // since pnpm 11 (including pnpm 12). Also recognize custom global dirs whose folder is not named
  // `global` via pnpm's versioned 64-hex group hash layout (`<global-dir>/v11/<sha256>`).
  const pnpm =
    /^(.*\/global)\/(?:5|v\d+)(?:\/|$)/.exec(above) ??
    /^(.+)\/v\d+\/[0-9a-f]{64}(?:\/|$)/.exec(above)
  if (pnpm?.[1]) return { manager: 'pnpm', dir: original(pnpm[1].length) }
  // pnpm's shared virtual store tells pnpm, but not the global dir that links to it.
  if (/\/store\/v\d+\/links\//.test(above)) return { manager: 'pnpm', dir: null }
  // npm keeps global packages in `<prefix>/lib/node_modules` off Windows.
  if (!windows && above.endsWith('/lib')) return { manager: 'npm', dir: original(at - 4) }
  // On Windows the prefix itself holds `node_modules`; a tree nested in another is no prefix.
  const nested = above.includes('/node_modules/')
  return {
    manager: 'npm',
    dir: windows && !nested ? npmPrefixOf(file, npmPackage, platform) : null,
  }
}

/** Folders of managers whose installs Kettu cannot update, by the part of the path that tells. */
const OTHER_MANAGERS: readonly { name: string; at: RegExp }[] = [
  { name: 'Volta', at: /\/\.volta\/|\/volta\/(?:bin|tools\/image\/packages)\// },
  // mise's npm backend keeps each package in a folder of its own; its Node.js is npm's as usual.
  { name: 'mise', at: /\/mise\/(?:shims|installs\/npm-[^/]+)\// },
  { name: 'asdf', at: /\/\.asdf\/shims\// },
  { name: 'proto', at: /\/\.proto\/(?:shims|bin)\// },
  { name: 'Nix', at: /^\/nix\/store\/|\/\.nix-profile\// },
  { name: 'Deno', at: /\/\.deno\/bin\// },
  { name: 'Snap', at: /^\/snap\// },
  { name: 'Scoop', at: /\/scoop\/(?:shims|apps\/(?!.*\/node_modules\/))/ },
  { name: 'Chocolatey', at: /\/chocolatey\/(?:bin|lib)\// },
]

/**
 * The manager that owns `file` when Kettu has no update command for its installs: npm or the
 * program's own updater would put a second copy beside it. A Homebrew formula's bundled
 * `node_modules` counts, unless it is the harness's own formula. Null for any other file.
 */
export function otherManagerOf(
  installs: Pick<BinaryInstalls, 'brew'>,
  file: string,
  platform: Platform,
): string | null {
  const slashed = platform === 'win32' ? file.replaceAll('\\', '/').toLowerCase() : file
  const keg = /\/Cellar\/([^/]+)\/[^/]+\/libexec\//.exec(slashed)?.[1]
  if (keg) return keg === installs.brew?.split('/').pop() ? null : 'Homebrew'
  return OTHER_MANAGERS.find((manager) => manager.at.test(slashed))?.name ?? null
}

/**
 * The global package-manager install `file` belongs to, checking `installs.npm` first and then
 * any companion `npmPlatformPackages` (such as hoisted `@openai/codex-win32-x64`).
 */
export function packageGlobalInstallOf(
  installs: Pick<BinaryInstalls, 'npm' | 'npmPlatformPackages'>,
  file: string,
  platform: Platform,
): GlobalInstall | null {
  if (!installs.npm) return null
  const direct = globalInstallOf(file, installs.npm, platform)
  if (direct) return direct
  for (const pkg of installs.npmPlatformPackages ?? []) {
    const match = globalInstallOf(file, pkg, platform)
    if (match) return match
  }
  return null
}

/**
 * Whether `file` lives inside a desktop app or store package (such as Windows Microsoft Store /
 * MSIX `WindowsApps` or a macOS `.app/Contents/` bundle) whose binaries are updated by the
 * enclosing app rather than by a standalone CLI self-update command.
 */
export function isAppManagedBinaryPath(file: string, platform: Platform): boolean {
  if (platform === 'win32') {
    const normalized = file
      .toLowerCase()
      .replaceAll('\\', '/')
      .replace(/^\/\/\?\//, '')
    return (
      /^[a-z]:\/(?:program files(?: \(x86\))?\/)?windowsapps\//.test(normalized) ||
      normalized.includes('/appdata/local/microsoft/windowsapps/')
    )
  }
  if (platform === 'darwin') {
    return /\.app\/contents\//i.test(file)
  }
  return false
}

const SHELL_RUNTIME_BIN_RE = /^(?:node|bun|deno|sh|bash|dash|zsh|pwsh|cmd)(?:\.exe)?$/i

const SHELL_SHIM_ANCHOR_RE =
  /"\$(?:basedir_abs|basedir_win|basedir|\{(?:basedir_abs|basedir_win|basedir)\})(?:\/([^"$]+)"|"\/'([^']*(?:'\\''[^']*)*)')/g

/**
 * The file a POSIX shell shim starts, as npm and pnpm (including pnpm 12's `$basedir_abs` and
 * `# cmd-shim-target=` shims) write one for each global command. Null for any other file.
 */
export function shellShimTarget(text: string, shim: string): string | null {
  if (!/^#!\/bin\/sh(?:\s|$)/.test(text)) return null
  const lines = text.split(/\r?\n/)
  let lastNonEmpty = ''
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.trim().length > 0) {
      lastNonEmpty = line
      break
    }
  }
  if (lastNonEmpty.startsWith('# cmd-shim-target=')) {
    const raw = lastNonEmpty.slice('# cmd-shim-target='.length)
    if (!raw || raw.startsWith('pkg:')) return null
    // A Windows-host sh shim opened from WSL/POSIX carries a drive-letter marker (`C:/...`);
    // fall through to `$basedir*` resolution so it resolves against the POSIX shim folder.
    if (!/^[a-z]:[\\/]/i.test(raw)) {
      return path.posix.resolve(path.posix.dirname(shim), raw)
    }
  }
  // Legacy pnpm context-aware shims dispatch through `.pnpm-shim-v1`; without a usable
  // `# cmd-shim-target=` marker above, there is no package target in the `exec` line.
  if (lines.some((line) => line === '# pnpm-shim-style=context-aware')) return null

  const execLines = lines.filter((line) => /^\s*exec\s+/.test(line))
  const searchText =
    execLines.length > 0
      ? execLines.join('\n')
      : lines.filter((line) => !/^\s*(?:export\s+)?NODE_PATH=/.test(line)).join('\n')

  const targets: string[] = []
  for (const match of searchText.matchAll(SHELL_SHIM_ANCHOR_RE)) {
    const rel =
      match[1] !== undefined
        ? match[1]
        : match[2] !== undefined
          ? match[2].replaceAll("'\\''", "'")
          : ''
    if (!rel) continue
    if (SHELL_RUNTIME_BIN_RE.test(path.posix.basename(rel))) continue
    targets.push(rel)
  }
  const target = targets.at(-1)
  return target ? path.posix.resolve(path.posix.dirname(shim), target) : null
}

/** Sidecar paths pnpm 12 writes beside a native executable shim or hard-linked Windows `.exe`. */
export interface PnpmNativeShimSidecars {
  /** `.pnpm-shim-v1-<name>-target` holding the encoded target path. */
  targetSidecar: string
  /** Windows-only `.pnpm-exe-link-v1-<name>` marker beside a hard-linked single-file `.exe`. */
  exeLinkRecord: string | null
  /** Windows-only `<name>.cmd` sibling shim paired with `exeLinkRecord`. */
  cmdSibling: string | null
}

/**
 * Sidecar metadata paths pnpm 12 creates beside a native shim executable (on all platforms) or
 * beside a hard-linked `.exe` bin on Windows. Null when `file` cannot carry pnpm 12 sidecars.
 */
export function pnpmNativeShimSidecars(
  file: string,
  platform: Platform,
): PnpmNativeShimSidecars | null {
  const p = platformPath(platform)
  const dir = p.dirname(file)
  const base = p.basename(file)
  if (!base || base.startsWith('.')) return null
  if (platform === 'win32') {
    if (!/\.exe$/i.test(base)) return null
    const name = base.slice(0, -4)
    if (!name || name.startsWith('.')) return null
    return {
      targetSidecar: p.join(dir, `.pnpm-shim-v1-${name}-target`),
      exeLinkRecord: p.join(dir, `.pnpm-exe-link-v1-${name}`),
      cmdSibling: p.join(dir, `${name}.cmd`),
    }
  }
  return {
    targetSidecar: p.join(dir, `.pnpm-shim-v1-${base}-target`),
    exeLinkRecord: null,
    cmdSibling: null,
  }
}

/**
 * Decodes pnpm 12's `.pnpm-shim-v1-<name>-target` sidecar payload (UTF-8 on POSIX, UTF-16LE on
 * Windows) and resolves the target path relative to `shim`'s directory. Returns null for empty,
 * malformed, or virtual (`pkg:<name>`) targets.
 */
export function decodePnpmNativeShimTarget(
  bytes: Uint8Array,
  shim: string,
  platform: Platform,
): string | null {
  if (bytes.byteLength === 0) return null
  const windows = platform === 'win32'
  if (windows && bytes.byteLength % 2 !== 0) return null
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const raw = windows ? buf.toString('utf16le') : buf.toString('utf8')
  if (!raw) return null

  let target: string
  if (raw.startsWith('rustup:')) {
    const rest = raw.slice('rustup:'.length)
    const nul = rest.indexOf('\0')
    if (nul < 0) return null
    target = rest.slice(nul + 1)
  } else if (raw.startsWith('exe:')) {
    target = raw.slice('exe:'.length)
  } else if (raw.startsWith('pkg:')) {
    return null
  } else {
    target = raw
  }
  if (!target || target.includes('\0')) return null

  const normalized = windows
    ? target.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\([a-z]:\\)/i, '$1')
    : target
  const p = platformPath(platform)
  return p.resolve(p.dirname(shim), normalized)
}

/**
 * The npm prefix a global package's file was installed under: the folder above its
 * `lib/node_modules`, or its `node_modules` on Windows. Null when the file is not in the package.
 */
export function npmPrefixOf(
  realPath: string,
  npmPackage: string,
  platform: Platform,
): string | null {
  const p = platformPath(platform)
  const windows = platform === 'win32'
  const file = windows ? realPath.replaceAll('/', '\\') : realPath
  const parts = [...(windows ? [] : ['lib']), 'node_modules', ...npmPackage.split('/')]
  const marker = `${p.sep}${parts.join(p.sep)}${p.sep}`
  const at = windows
    ? file.toLowerCase().lastIndexOf(marker.toLowerCase())
    : file.lastIndexOf(marker)
  return at > 0 ? file.slice(0, at) : null
}

/** The words after `npm` that update a global package, in the prefix it was installed under. */
function npmUpdateArgs(
  installs: BinaryInstalls,
  prefix?: string | null,
  version?: string,
): string[] {
  return [
    'install',
    '-g',
    ...(prefix ? ['--prefix', prefix] : []),
    ...(installs.ignoreScripts ? ['--ignore-scripts'] : []),
    npmSpec(installs, version ?? installs.npmTag ?? 'latest'),
  ]
}

/**
 * The command that brings the native program to an npm install on Windows that has only a `.cmd`
 * shim, for the user to run; `target` is the file the shim starts. Null for a shim that is not
 * the one npm wrote in its global prefix, such as a script of the user's own.
 */
export function npmShimUpdateCommand(
  installs: BinaryInstalls,
  shim: string,
  target: string,
): string | null {
  if (!installs.npm || !installs.npmUnsupportedOnWindows) return null
  const global = globalInstallOf(target, installs.npm, 'win32')
  if (global?.manager !== 'npm' || !global.dir) return null
  const folder = path.win32.resolve(path.win32.dirname(shim)).toLowerCase()
  if (folder !== path.win32.resolve(global.dir).toLowerCase()) return null
  return formatCommand({ command: 'npm', args: npmUpdateArgs(installs, global.dir) }, 'win32')
}

/** How a program is updated: the command shown, and what runs it, or a direct manifest update. */
export interface UpdatePlan {
  command: string
  run: { program: string; args: string[]; env?: Env } | null
  manifest?: { spec: ManifestBinarySpec; targetPath: string }
  /** What the run prints when it fails, for a command whose exit code does not tell. */
  failure?: RegExp
}

/** The failure a finished update printed although it exited with 0; null when it printed none. */
export function printedFailure(plan: UpdatePlan, output: string): string | null {
  // The last match says the most: a summary line comes before the reason.
  return plan.failure ? (output.match(plan.failure)?.at(-1) ?? null) : null
}

/**
 * Builds the program's own self-update command (e.g. `agy update` or `/custom/bin/agy update`).
 * Uses the bare executable name for standard script installs and the full path for custom locations
 * so a copy-pasted command targets the exact active binary.
 */
export function selfUpdatePlan(
  installs: Pick<
    BinaryInstalls,
    'selfUpdate' | 'selfUpdateVersion' | 'selfUpdateScriptOnly' | 'selfUpdateFailure'
  >,
  program: string,
  platform: Platform,
  fullPath = false,
  version?: string | null,
): UpdatePlan | null {
  if (fullPath && installs.selfUpdateScriptOnly) return null
  const args =
    version && isVersion(version) && installs.selfUpdateVersion
      ? installs.selfUpdateVersion(version)
      : installs.selfUpdate
  if (!args) return null
  const words = {
    command: fullPath ? program : platformPath(platform).basename(program),
    args,
  }
  return {
    command: formatCommand(words, platform),
    run: { program, args },
    ...(installs.selfUpdateFailure ? { failure: installs.selfUpdateFailure } : {}),
  }
}

/**
 * The update for the way the program was installed: its own update command or the install script
 * again, `brew upgrade`, `winget upgrade`, or the package manager's global install at the latest
 * version.
 */
export async function updatePlan(
  installs: BinaryInstalls,
  method: ProgramMethod,
  ctx: Pick<PlanContext, 'platform' | 'env' | 'npm' | 'isExecutable'> & {
    program: string
    /** The npm prefix the program was installed under, which may not be the PATH npm's own. */
    npmPrefix?: string | null
    /** pnpm's global dir, yarn's global folder or bun's folder the program was installed under. */
    globalDir?: string | null
    /** The installed Homebrew cask token (e.g. `claude-code@latest`), when detected from Caskroom. */
    brewCask?: string | null
    /** The version a package manager installs; its newest when not given. */
    version?: string
    /** Installs again a program that cannot run, whatever version it has. */
    reinstall?: boolean
  },
): Promise<UpdatePlan | null> {
  const { platform } = ctx
  switch (method) {
    case 'script': {
      // A program that cannot run cannot update itself either.
      const selfPlan = ctx.reinstall
        ? null
        : selfUpdatePlan(installs, ctx.program, platform, false, ctx.version)
      if (selfPlan) return selfPlan
      if (platform === 'win32') {
        if (!installs.scriptWin) return null
        const powershell = await findPowerShell(ctx)
        const plan = powerShellScriptPlan(installs.scriptWin, powershell)
        const env = installs.scriptEnv
        if (!env) return { command: plan.command, run: plan.run }
        const set = Object.entries(env).map(([k, v]) => `$env:${k}='${v.replace(/'/g, "''")}'`)
        return {
          command: [...set, plan.command].join('; '),
          run: plan.run ? { ...plan.run, env } : null,
        }
      }
      if (!installs.script) return null
      const shellName = installs.scriptShell ?? 'bash'
      const [shell, curl] = await Promise.all(
        [shellName, 'curl'].map((name) => findCommand(name, ctx)),
      )
      const plan = scriptPlan(
        installs.script,
        shellName,
        shell,
        curl,
        platform,
        installs.scriptArgs,
        installs.scriptEnv,
      )
      return { command: plan.command, run: plan.run }
    }
    case 'brew': {
      const caskName = ctx.brewCask ?? installs.brewCask
      const name = caskName ?? installs.brew
      if (!name) return null
      const brew = await findCommand('brew', ctx)
      const args = [ctx.reinstall ? 'reinstall' : 'upgrade', ...(caskName ? ['--cask'] : []), name]
      return {
        command: formatCommand({ command: 'brew', args }, platform),
        run: brew ? { program: brew, args } : null,
      }
    }
    case 'winget': {
      if (!installs.winget) return null
      const winget = await findCommand('winget', ctx)
      const args = [
        ctx.reinstall ? 'install' : 'upgrade',
        '--id',
        installs.winget,
        '-e',
        ...(ctx.reinstall ? ['--force'] : []),
      ]
      return {
        command: formatCommand({ command: 'winget', args }, platform),
        run: winget ? { program: winget, args: [...args, '--disable-interactivity'] } : null,
      }
    }
    case 'npm': {
      if (!installs.npm) return null
      const native = platform !== 'win32' || /\.exe$/i.test(ctx.program)
      if (installs.npmUnsupportedOnWindows && !native) return null
      const args = npmUpdateArgs(installs, ctx.npmPrefix, ctx.version)
      return {
        command: formatCommand({ command: 'npm', args }, platform),
        run: ctx.npm ? { program: ctx.npm, args: [...args, ...NPM_GLOBAL_FLAGS] } : null,
      }
    }
    case 'pnpm':
    case 'bun':
    case 'yarn': {
      if (!installs.npm || (platform === 'win32' && installs.npmUnsupportedOnWindows)) return null
      const args = [
        ...GLOBAL_ADD[method],
        ...(ctx.globalDir && method !== 'bun' ? [DIR_FLAG[method], ctx.globalDir] : []),
        ...(installs.ignoreScripts ? ['--ignore-scripts'] : []),
        npmSpec(installs, ctx.version ?? installs.npmTag ?? 'latest'),
      ]
      const tool = await findCommand(method, ctx)
      // bun has no flag for its folder. One other than the environment's own is named, or bun would
      // install a second copy.
      const env =
        method === 'bun' && ctx.globalDir && !isBunFolder(ctx.globalDir, ctx.env, platform)
          ? { BUN_INSTALL: ctx.globalDir }
          : null
      return {
        command: formatCommand({ command: method, args, ...(env ? { env } : {}) }, platform),
        run: tool ? { program: tool, args, ...(env ? { env } : {}) } : null,
      }
    }
    case 'archive':
      return null
  }
}

/** Whether bun installs global packages under `folder` in `env`: `BUN_INSTALL`, else `~/.bun`. */
function isBunFolder(folder: string, env: Env, platform: Platform): boolean {
  const p = platformPath(platform)
  const own =
    getEnv(env, 'BUN_INSTALL', platform)?.trim() ||
    p.join(getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ?? '', '.bun')
  const fold = (value: string): string =>
    platform === 'win32' ? p.resolve(value).toLowerCase() : p.resolve(value)
  return fold(own) === fold(folder)
}

/** How pnpm, bun and yarn add and remove a global package. */
const GLOBAL_ADD = { pnpm: ['add', '-g'], bun: ['add', '-g'], yarn: ['global', 'add'] } as const
const GLOBAL_REMOVE = {
  npm: ['uninstall', '-g'],
  pnpm: ['remove', '-g'],
  bun: ['remove', '-g'],
  yarn: ['global', 'remove'],
} as const
/** The flag that names the folder a global install is in; bun has none. */
const DIR_FLAG = { npm: '--prefix', pnpm: '--global-dir', yarn: '--global-folder' } as const

/**
 * What removes a global package, with the tool that installed it, from the folder it was found
 * in; `tool` is the tool's name, looked up when it runs. Null for npm or pnpm without its folder,
 * since the one on PATH may hold another copy.
 */
export function uninstallPlan(
  manager: PackageManager,
  npmPackage: string,
  dir: string | null,
  platform: Platform,
): { command: string; tool: PackageManager; args: string[] } | null {
  if ((manager === 'npm' || manager === 'pnpm') && !dir) return null
  const args = [
    ...GLOBAL_REMOVE[manager],
    ...(dir && manager !== 'bun' ? [DIR_FLAG[manager], dir] : []),
    npmPackage,
  ]
  return { command: formatCommand({ command: manager, args }, platform), tool: manager, args }
}
