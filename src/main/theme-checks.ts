// What checking the installed themes found, kept from one start to the next. A check reads and parses
// every file of a theme; as long as they stay the same, so does what it finds, and the start only has
// to ask the file system. And the themes a start reads before its window, which are those in use.

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { PLUGIN_THEMES_FILE, pluginOfTheme } from '@shared/plugin-themes'
import { BUILTIN_THEME_ID, type InstalledTheme } from '@shared/themes'
import { JsonFileWriter } from './json-file'
import { createLogger } from './log'
import { fingerprintTime } from './theme-fingerprint'
import {
  readPluginThemes,
  readThemeFolder,
  readThemeTweaksFolder,
  type CachedPluginThemeEntry,
  type CachedThemeEntry,
  type ThemeFolder,
  type ThemeTweaksFolder,
} from './themes'

const FILE = 'theme-checks.json'
const FORMAT = 1
/** Well after a start, which this only makes faster the next time. */
const WRITE_DELAY_MS = 5_000
/**
 * Two changes right after each other can leave a file with one time and size, and a check between
 * them with what the first one wrote. So only a theme left alone since well before Kettu started is
 * kept; the next start checks the others again.
 */
const SETTLED_MS = 5_000
const STARTED_AT = Date.now()

/** The installed themes as they were last found, each good only while its fingerprint is the same. */
export interface CheckedThemes {
  themes: ReadonlyMap<string, CachedThemeEntry>
  plugins: ReadonlyMap<string, CachedPluginThemeEntry>
}

/** What a start has read before its window, for the theme store to go on from. */
export interface ThemesInUse {
  ids: ReadonlySet<string>
  /** Those of `ids` that only another build has checked: enough to make the window with. */
  unchecked: ReadonlySet<string>
  /** What this build found of all themes. */
  checks: CheckedThemes
}

const NONE: CheckedThemes = { themes: new Map(), plugins: new Map() }

interface StoredCheck {
  id: string
  kind: 'file' | 'package'
  fingerprint: string
  installed: InstalledTheme
  /** Of a theme a plugin brings: where the plugin has it, and what its files held. */
  brought?: { file: string; digest: string }
}

const checksum = (themes: unknown): string =>
  createHash('sha256').update(JSON.stringify(themes)).digest('hex')

/** The file as Kettu wrote it; null for one that is damaged, was edited or has another format. */
function parse(text: string): { build: string; themes: StoredCheck[] } | null {
  try {
    const { format, build, sum, themes } = JSON.parse(text) as Record<string, unknown>
    if (format !== FORMAT || typeof build !== 'string' || !Array.isArray(themes)) return null
    return sum === checksum(themes) ? { build, themes: themes as StoredCheck[] } : null
  } catch {
    return null
  }
}

function checkedThemes(stored: readonly StoredCheck[]): CheckedThemes {
  const themes = new Map<string, CachedThemeEntry>()
  const plugins = new Map<string, CachedPluginThemeEntry>()
  for (const { id, kind, fingerprint, installed, brought } of stored) {
    const { plugin } = installed
    if (!brought || !plugin) themes.set(id, { fingerprint, kind, installed, earlier: true })
    else {
      plugins.set(id, {
        file: brought.file,
        pluginId: plugin.id,
        plugin: plugin.title,
        fingerprint,
        installed,
        contents: { digest: brought.digest, edits: 0 },
      })
    }
  }
  return { themes, plugins }
}

/** The themes of a folder that are fit to keep: none that changed after `settled`. */
function toStore(folder: ThemeFolder, settled: number): StoredCheck[] {
  return folder.installed.flatMap((theme): StoredCheck[] => {
    const { id } = theme
    const fingerprint = folder.fingerprints?.get(id)
    if (!fingerprint || fingerprintTime(fingerprint) > settled) return []
    const kind = folder.packageRoots?.has(id) ? 'package' : 'file'
    const installed = { ...theme }
    // Counted anew in each run.
    delete installed.edits
    if (!installed.plugin) return [{ id, kind, fingerprint, installed }]
    const file = folder.pluginEntries?.get(id)?.file
    const digest = folder.contents?.get(id)?.digest
    if (!file || !digest) return []
    return [{ id, kind, fingerprint, installed, brought: { file, digest } }]
  })
}

const keyOf = (themes: readonly StoredCheck[]): string =>
  JSON.stringify(
    themes.map(({ id, fingerprint, installed, brought }) => [
      id,
      fingerprint,
      installed.plugin,
      brought,
    ]),
  )

export class ThemeChecks {
  private readonly writer: JsonFileWriter
  /** What the file holds or is about to, so a scan that finds the same writes nothing. */
  private kept: string | null

  private constructor(
    file: string,
    private readonly build: string,
    /** What the last run found, whichever build it was. */
    readonly last: CheckedThemes,
    /** Whether that was this build, so that it need not look again. */
    readonly current: boolean,
    kept: string | null,
    private readonly settled: number,
  ) {
    this.writer = new JsonFileWriter(file, createLogger('themes'), WRITE_DELAY_MS)
    this.kept = kept
  }

  /** `program` is a file each build makes anew, as two of them can have one version. */
  static async load(
    userDataPath: string,
    version: string,
    program: string,
    startedAt = STARTED_AT,
  ): Promise<ThemeChecks> {
    const file = join(userDataPath, 'state', FILE)
    const [text, made] = await Promise.all([
      // Read once and without a word: a start does not wait for what it can find out itself.
      readFile(file, 'utf8').catch(() => ''),
      stat(program).catch(() => null),
    ])
    const stored = parse(text)
    const build = `${version} ${made?.mtimeMs ?? 0}`
    const current = stored?.build === build
    const last = stored ? checkedThemes(stored.themes) : NONE
    const kept = current ? keyOf(stored.themes) : null
    return new ThemeChecks(file, build, last, current, kept, startedAt - SETTLED_MS)
  }

  /** Keeps what a read of every theme found, for the next start. */
  save(folder: ThemeFolder, plugin: ThemeFolder): void {
    const themes = [...toStore(folder, this.settled), ...toStore(plugin, this.settled)]
    const key = keyOf(themes)
    if (key === this.kept) return
    this.kept = key
    this.writer.schedule({ format: FORMAT, build: this.build, sum: checksum(themes), themes })
  }

  /** Writes what is still to be written. */
  flush(): Promise<void> {
    return this.writer.flush()
  }
}

export interface ThemeFiles {
  dir: string
  tweaksDir: string
  /** The list of the themes plugins bring. */
  pluginFile: string
}

export const themeFilesIn = (userDataPath: string): ThemeFiles => ({
  dir: join(userDataPath, 'themes'),
  tweaksDir: join(userDataPath, 'theme-tweaks'),
  pluginFile: join(userDataPath, PLUGIN_THEMES_FILE),
})

/** What a start makes the theme store of, which reads the other themes at its first refresh. */
export interface StartThemes {
  folder: ThemeFolder
  plugin: ThemeFolder
  tweaks: ThemeTweaksFolder
  inUse: ThemesInUse
  checks: ThemeChecks
}

/** Reads the `chosen` theme, the user's changes to it and to Kettu's own look, and no other. */
export async function readStartThemes(
  files: ThemeFiles,
  choosing: Promise<string>,
  loading: Promise<ThemeChecks>,
): Promise<StartThemes> {
  const [chosen, checks] = await Promise.all([choosing, loading])
  const { themes, plugins } = checks.last
  const ids = new Set([BUILTIN_THEME_ID, chosen])
  const index = { indexFingerprint: null, entries: plugins, hasFailures: false, reread: false }
  const none: ThemeFolder = { installed: [], failed: new Map() }
  const [folder, plugin] = await Promise.all([
    readThemeFolder(files.dir, themes, undefined, undefined, ids),
    pluginOfTheme(chosen) === null
      ? none
      : readPluginThemes(files.pluginFile, process.platform, index, undefined, ids),
  ])
  const installed = [...folder.installed, ...plugin.installed]
  const tweaks = await readThemeTweaksFolder(
    files.tweaksDir,
    (id) => installed.find((theme) => theme.id === id) ?? null,
    (id) => folder.packageRoots?.get(id) ?? plugin.packageRoots?.get(id) ?? null,
    undefined,
    undefined,
    undefined,
    ids,
  )
  // Not read again above, as its files are the same, but only another build has checked them.
  const unchecked = checks.current
    ? []
    : installed.filter((theme) =>
        [themes.get(theme.id)?.installed, plugins.get(theme.id)?.installed].includes(theme),
      )
  const inUse = {
    ids,
    unchecked: new Set(unchecked.map(({ id }) => id)),
    checks: checks.current ? checks.last : NONE,
  }
  return { folder, plugin, tweaks, inUse, checks }
}
