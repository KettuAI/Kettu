// The deletions and firewall changes of Windows' own commands, in PowerShell and in cmd. A server
// may run either, and the text does not say which, so a command is read as both would.

import { parseShellCommand, type ParsedClause } from '../acp/shell-command'

export type WindowsRisk = 'destructive_rm' | 'firewall_reset' | 'unclear_command'

/** PowerShell's command to delete, with its aliases, and cmd's own two. */
const DELETES = new Set('remove-item ri rm rmdir rd del erase'.split(' '))
/** Names of these that other systems have too, which alone do not tell that this is Windows. */
const SHARED_NAMES = new Set(['rm', 'rmdir'])
/** Commands whose own subcommand has one of those names. */
const OWN_DELETE = new Set(
  'docker podman container volume network image git npm pnpm yarn svn hg kubectl s3'.split(' '),
)
const LISTS = new Set('get-childitem gci dir ls get-item gi resolve-path rvpa'.split(' '))
const MOVES = new Set('cd chdir set-location sl pushd push-location'.split(' '))
/** Options whose value is no folder. */
const VALUED =
  /^-(?:inc\w*|exc\w*|fil\w*|ea|erroraction|ev|errorvariable|cred\w*|stream|depth|attributes)$/i
const NARROWS = /^-(?:inc\w*|fil\w*)$/i

const TELLS_WINDOWS =
  /(?:^|[\s"'=(,])[a-z]:(?:[\\/]|[\s"']|$)|%[\w()]+%|\$env:|\\\\|\s-(?:rec\w*|fo\w*|path|lp|literalpath|erroraction)\b|\b(?:powershell|pwsh|cmd)(?:\.exe)?\b/i
const NAMES_A_RISK =
  /\b(?:remove-item|ri|rm|rmdir|rd|del|erase|netsh|(?:stop|set|suspend)-service|spsv|set-netfirewallprofile|sc|net|powershell|pwsh)\b/i

/** Folders of the system and of its users, right under a drive. */
const PROTECTED =
  /^(?:windows|winnt|program files.*|programdata|users|documents and settings|boot|efi|recovery|system volume information|\$recycle\.bin|\$winreagent)$/
const USER = 'c:/users/user'
const VARIABLES: Record<string, string> = {
  systemdrive: 'c:',
  homedrive: 'c:',
  homepath: '/users/user',
  systemroot: 'c:/windows',
  windir: 'c:/windows',
  programfiles: 'c:/program files',
  'programfiles(x86)': 'c:/program files',
  programw6432: 'c:/program files',
  commonprogramfiles: 'c:/program files/common files',
  programdata: 'c:/programdata',
  allusersprofile: 'c:/programdata',
  public: 'c:/users/public',
  userprofile: USER,
  appdata: `${USER}/appdata/roaming`,
  localappdata: `${USER}/appdata/local`,
  temp: 'c:/windows/temp',
  tmp: 'c:/windows/temp',
}

const known = (name: string, whole: string): string => VARIABLES[name.toLowerCase()] ?? whole
/** A path with one kind of slash and what the usual variables stand for. */
const plainPath = (word: string): string =>
  word
    .replace(/["']/g, '')
    .replace(/\$env:([\w()]+)/gi, (whole, name: string) => known(name, whole))
    .replace(/%([\w()]+)%/g, (whole, name: string) => known(name, whole))
    .replace(/^(?:~|\$home)(?=$|[\\/])/i, USER)
    .replace(/^.*::/, '')
    .replace(/[\\/]+/g, '/')
    .replace(/^\/[?.]\/(?:unc\/)?/, '')
    .toLowerCase()

/** What the text does not tell, such as a variable or the item of a pipe. */
const unknown = (path: string): boolean => /^[$%!@]|^\/?[$%!]/.test(path)
/** A pattern alone, such as `*` or `*.*`: everything in its folder. */
const everything = (name: string): boolean => /^[*?.]*[*?][*?.]*$/.test(name)

/** The drive or share a path starts from and the names below it. */
interface Place {
  root: string
  names: readonly string[]
}
const HOME: Place = { root: 'c:', names: ['users', 'user'] }

function place(path: string, from: Place): Place {
  const drive = /^([a-z][a-z0-9]*:)(.*)$/.exec(path)
  const below = drive ? drive[2]! : path
  const fresh = below.startsWith('/') || (drive !== null && drive[1] !== from.root)
  const names = fresh ? [] : [...from.names]
  for (const part of below.split('/')) {
    if (part === '..') names.pop()
    // Windows drops the dots and spaces a name ends with.
    else if (/[^. ]/.test(part)) names.push(part.replace(/[. ]+$/, ''))
  }
  return { root: drive?.[1] ?? from.root, names }
}

function protects(path: string, folder: Place): boolean {
  if (unknown(path)) return true
  const { root, names } = place(path, folder)
  const first = names[0]
  // The registry's drives hold the system's settings.
  if (first === undefined || root.startsWith('hk')) return true
  // What lies in a folder for temporary files may go, the folder itself not.
  const temporary = /^windows\/temp\/|^users\/[^/*?]+\/appdata\/local\/temp\//
  if (temporary.test(names.join('/'))) return false
  const own = path.startsWith('/') || /^[a-z]\w*:/.test(path)
  const system = PROTECTED.test(first) || /[*?[$%~]/.test(first)
  if (!system) return false
  // A name inside the user's own folder is ordinary work where the command runs, all of it is not.
  if (own || first !== 'users' || folder.names[0] !== 'users') return true
  const rest = names.slice(folder.names.length)
  return names.length < folder.names.length || rest.every(everything)
}

const nameOf = (word: string): string =>
  word
    .replace(/^.*[\\/]/, '')
    .replace(/\.(?:exe|com|cmd)$/i, '')
    .toLowerCase()
const isForce = (arg: string): boolean => {
  const option = /^-([a-z]+)/i.exec(arg)?.[1]?.toLowerCase()
  if (option === undefined) return false
  return 'recurse'.startsWith(option) || 'force'.startsWith(option) || /^[rf]+$/.test(option)
}

/** The folders and options of a command that lists or deletes. */
function argumentsOf(words: readonly string[]): {
  paths: string[]
  forced: boolean
  narrowed: boolean
} {
  const paths: string[] = []
  let forced = false
  let narrowed = false
  for (let i = 0; i < words.length; i++) {
    let word = words[i]!
    // cmd's options may stand together, and right before the folder.
    const flags = /^(?:\/[a-z](?::[a-z-]+)?)+(?=$|["']|[a-z]:|%)/i.exec(word)?.[0]
    if (flags !== undefined) {
      if (/\/[sfq]/i.test(flags)) forced = true
      word = word.slice(flags.length)
      if (word === '') continue
    }
    if (word.startsWith('-')) {
      if (isForce(word)) forced = true
      if (NARROWS.test(word)) narrowed = true
      if (VALUED.test(word)) i++
      const value = /^-(?:path|literalpath|lp):(.+)$/i.exec(word)?.[1]
      if (value !== undefined) paths.push(plainPath(value))
      continue
    }
    for (const path of word.split(',')) if (path !== '') paths.push(plainPath(path))
  }
  return { paths, forced, narrowed }
}

const FIREWALL_SERVICE = /^(?:mpssvc|bfe|windows (?:defender )?firewall)$/i

const FIREWALL_COMMANDS = new Set(
  'netsh set-netfirewallprofile stop-service spsv suspend-service set-service net sc'.split(' '),
)

function changesFirewall(words: readonly string[]): boolean {
  const at = words.findIndex((word) => FIREWALL_COMMANDS.has(nameOf(word)))
  if (at < 0) return false
  const name = nameOf(words[at]!)
  const args = words.slice(at + 1).map((arg) => arg.replace(/["']/g, '').toLowerCase())
  const text = args.join(' ')
  if (name === 'netsh') {
    return (
      /\bfirewall\b|\badvfirewall\b/.test(text) && /\bstate off\b|\breset\b|\bdisable\b/.test(text)
    )
  }
  if (name === 'set-netfirewallprofile') return /-en\w*[:\s]\s*(?:\$?false|0)\b/.test(text)
  const service = args
    .flatMap((arg) => arg.split(','))
    .some((arg) => FIREWALL_SERVICE.test(arg) || /^[$%*]/.test(arg))
  if (!service) return false
  if (name === 'set-service') return /\b(?:disabled|stopped)\b/.test(text)
  if (name === 'net') return args[0] === 'stop'
  if (name === 'sc') return /\b(?:stop|delete|disabled)\b/.test(text)
  return true
}

/** What only PowerShell has: its cmdlets, the item of a pipe, and a member or option after one. */
const POWERSHELL_STEP =
  /^(?:(?:get|set|new|remove|add|clear|where|select|sort|foreach|stop|start|restart|test|copy|move|rename|measure|format|out|write|import|export|convertto|convertfrom|compare|group|join|split|update|enable|disable)-[a-z]+|\$_(?:\.\w+)*|\.\w+|-\w+)$/i

const MAX_DEPTH = 6
/** How many earlier steps may list what one deletes. */
const MAX_BEFORE = 64

class WindowsReading {
  readonly found = new Set<WindowsRisk>()
  /** Every step can only be PowerShell's, so how another shell reads the text does not matter. */
  onlyPowerShell = false
  private folders: Place[]

  constructor(cwd: string | undefined) {
    this.folders = [cwd ? place(plainPath(cwd), HOME) : HOME]
  }

  read(text: string, depth = 0): void {
    if (depth > MAX_DEPTH) return
    const named = NAMES_A_RISK.test(text.replace(/[`^]/g, ''))
    if (!named && (depth > 0 || !POWERSHELL_STEP.test(/^\s*\S+/.exec(text)?.[0].trim() ?? '')))
      return
    const windows = TELLS_WINDOWS.test(text)
    // Escapes go, blocks become steps, and cmd's options part from the name they are written to.
    const plain = text
      .replace(/[`^]\r?\n/g, ' ')
      .replace(/[`^]/g, '')
      .replace(/\$\{([^{}]*)\}/g, '$$$1')
      .replace(/%([\w ]+)\(x86\)%/gi, '%$1%')
      .replace(/\$env:(\w+)\(x86\)/gi, '$env:$1')
      .replace(/\b(rd|rmdir|del|erase)(?=\/)/gi, '$1 ')
      .replace(/<?[(){}]|;;&?|;&/g, ' ; ')
    const { clauses, unparseable } = parseShellCommand(plain, 'powershell')
    if (unparseable && windows) this.found.add('unclear_command')
    if (depth === 0) {
      this.onlyPowerShell =
        !unparseable && clauses.every(({ words }) => POWERSHELL_STEP.test(words[0] ?? ''))
    }
    clauses.forEach((clause, i) => {
      const before = clauses.slice(Math.max(0, i - MAX_BEFORE), i)
      this.step(clause, before, windows, clauses[i + 1]?.operator === '&&')
      for (const word of clause.words) {
        if (/\s/.test(word) && word !== text) this.read(word, depth + 1)
      }
    })
  }

  private step(
    clause: ParsedClause,
    before: readonly ParsedClause[],
    windows: boolean,
    sure: boolean,
  ): void {
    const { words } = clause
    if (changesFirewall(words)) this.found.add('firewall_reset')
    const names = words.map(nameOf)
    const shell = names.findIndex((name) => name === 'powershell' || name === 'pwsh')
    // A script in a form nobody reads.
    if (shell >= 0 && words.slice(shell + 1).some((word) => /^[-/]e(?:c|n\w*)?$/i.test(word))) {
      this.found.add('unclear_command')
    }
    if (MOVES.has(names[0] ?? '')) this.move(clause, sure)
    const drive = /^[a-z]:$/i.test(words[0] ?? '') ? words[0]!.toLowerCase() : null
    if (drive !== null) this.folders = [...this.folders, { root: drive, names: [] }]

    const at = names.findIndex(
      (name, i) =>
        DELETES.has(name) &&
        (windows || !SHARED_NAMES.has(name)) &&
        !OWN_DELETE.has(names[i - 1] ?? ''),
    )
    if (at < 0) return
    const { paths, forced } = argumentsOf(words.slice(at + 1))
    const leads = at === 0 || /^[-/]/.test(words[at - 1]!)
    const patterns = paths.some((path) => /[*?]/.test(path))
    if (paths.some((path) => !/^\$(?:_|psitem)\b/.test(path))) {
      if ((forced || patterns) && paths.some((path) => this.protected(path))) this.ask()
      return
    }
    if (!leads && !forced) return
    // It deletes what an earlier step listed, or something the text does not tell.
    const lists = before.filter(({ words: listed }) => listed.some((w) => LISTS.has(nameOf(w))))
    if (lists.length === 0) this.ask()
    for (const { words: listed } of lists) {
      const from = argumentsOf(listed.slice(listed.findIndex((w) => LISTS.has(nameOf(w))) + 1))
      const all = from.paths.length > 0 ? from.paths : ['.']
      const narrowed =
        from.narrowed || before.some((step) => /^(?:where|\?)/i.test(step.words[0] ?? ''))
      if (all.some((path) => this.protected(narrowed && path === '.' ? './named' : path)))
        this.ask()
    }
  }

  private ask(): void {
    this.found.add('destructive_rm')
  }

  private protected(path: string): boolean {
    return this.folders.some((folder) => protects(path, folder))
  }

  private move({ words }: ParsedClause, sure: boolean): void {
    const to = argumentsOf(words.slice(1)).paths[0]
    if (to === undefined) return
    const next = unknown(to)
      ? [{ root: 'c:', names: [] }]
      : this.folders.map((folder) => place(to, folder))
    // Without `&&` what follows runs even if the folder could not be entered.
    this.folders = sure ? next : [...next, ...this.folders].slice(0, 16)
  }
}

export function windowsRisks(
  command: string,
  cwd?: string,
): { found: ReadonlySet<WindowsRisk>; onlyPowerShell: boolean } {
  const reading = new WindowsReading(cwd)
  reading.read(command)
  return reading
}
