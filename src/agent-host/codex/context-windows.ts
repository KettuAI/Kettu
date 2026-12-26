// The context windows the threads of one Codex process were given: the model catalogs that carry
// them, which are removed with the threads, and what Codex reports against them.

import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { formatContextWindowCompact } from '@shared/provider-model-display'
import type { ThreadEntry } from '@shared/thread'
import { t } from '../i18n'
import type { CodexLaunch } from './connection'
import {
  bundledModels,
  keepsOwnWindow,
  modelsWithWindow,
  parseCatalog,
  usableWindow,
  writeCatalog,
  type CatalogModel,
  type CodexProgram,
  type CodexWindow,
} from './model-catalog'
import { fingerprintCodexCatalog } from './originator'

const FOLDER = 'kettu-codex-models-'

/** What a thread is opened with for its model's window. */
export interface ThreadWindow {
  /** Over the thread's configuration. */
  config: { model_context_window?: number; model_catalog_json?: string }
  /** What Codex should report; null when nobody chose the window. */
  expected: { tokens: number; usable: number } | null
}

interface CatalogFile {
  written: Promise<boolean>
  threads: Set<string>
  /** Threads being opened with it, which have no id yet. */
  opening: number
}

function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Removes what a Kettu that ended without closing Codex left. */
async function removeLeftovers(root: string): Promise<void> {
  for (const name of await readdir(root).catch(() => [])) {
    const pid = name.startsWith(FOLDER) ? parseInt(name.slice(FOLDER.length), 10) : NaN
    if (Number.isNaN(pid) || processRuns(pid)) continue
    await rm(path.join(root, name), { recursive: true, force: true }).catch(() => {})
  }
}

export class CodexContextWindows {
  private folder: Promise<string> | null = null
  private folderPath: string | null = null
  private models: Promise<CatalogModel[] | null> | null = null
  private readonly files = new Map<string, CatalogFile>()
  private readonly expected = new Map<string, NonNullable<ThreadWindow['expected']>>()

  constructor(
    private readonly codex: CodexProgram | null,
    /** The catalog the user's own configuration names, which a thread's replaces. */
    private readonly userCatalog: () => Promise<string | null>,
    private readonly log: (level: 'info' | 'warn', message: string) => void,
    private readonly root: string = os.tmpdir(),
  ) {}

  /** The window for a thread on `model`; nothing where Codex's own stands. */
  async prepare(model: string, window: CodexWindow): Promise<ThreadWindow> {
    let models: CatalogModel[] | null = null
    let file: string | null = null
    try {
      models = await this.knownModels()
      const next = models && modelsWithWindow(models, model, window)
      file = next ? await this.write(next) : null
    } catch (error) {
      this.log('warn', `Could not write a Codex model catalog: ${(error as Error).message}`)
    }
    return {
      config: {
        ...(keepsOwnWindow(models, model, window) ? {} : { model_context_window: window.tokens }),
        ...(file ? { model_catalog_json: file } : {}),
      },
      expected: window.guessed
        ? null
        : { tokens: window.tokens, usable: usableWindow(window.tokens, model, models) },
    }
  }

  /** `threadId` runs with `window` from now on; without one, with Codex's own. */
  opened(threadId: string, window: ThreadWindow | undefined): void {
    const path = window?.config.model_catalog_json
    const file = path ? this.files.get(path) : undefined
    if (file) {
      file.opening--
      file.threads.add(threadId)
    }
    this.release(threadId, path)
    if (window?.expected) this.expected.set(threadId, window.expected)
    else this.expected.delete(threadId)
  }

  closed(threadId: string): void {
    this.release(threadId)
    this.expected.delete(threadId)
  }

  /** Says that Codex uses another window than the chosen one; null while it uses that. */
  notice(threadId: string, reported: number | null | undefined): ThreadEntry | null {
    const expected = this.expected.get(threadId)
    if (!expected || !reported) return null
    if (reported === expected.tokens || Math.abs(reported - expected.usable) <= 1) return null
    return {
      kind: 'notice',
      // The same for the same two windows, so that a session says it once.
      id: `codex-window-${expected.tokens}-${reported}`,
      severity: 'warning',
      title: t('codex.notice.contextWindow', {
        reported: formatContextWindowCompact(reported) ?? String(reported),
        configured: formatContextWindowCompact(expected.tokens) ?? String(expected.tokens),
      }),
    }
  }

  /** Synchronous, as the host may be ending. */
  dispose(): void {
    this.files.clear()
    this.expected.clear()
    if (this.folderPath) rmSync(this.folderPath, { recursive: true, force: true })
  }

  private release(threadId: string, except?: string): void {
    for (const [name, file] of this.files) {
      if (name === except || !file.threads.delete(threadId)) continue
      if (file.threads.size > 0 || file.opening > 0) continue
      this.files.delete(name)
      void rm(name, { force: true }).catch(() => {})
    }
  }

  private ownFolder(): Promise<string> {
    this.folder ??= (async () => {
      await removeLeftovers(this.root)
      this.folderPath = await mkdtemp(path.join(this.root, `${FOLDER}${process.pid}-`))
      return this.folderPath
    })()
    return this.folder
  }

  private async knownModels(): Promise<CatalogModel[] | null> {
    const own = await this.userCatalog().catch(() => null)
    const chosen = own ? parseCatalog(await readFile(own, 'utf8').catch(() => '')) : null
    if (chosen) return chosen
    const { codex } = this
    if (!codex) return null
    this.models ??= this.ownFolder().then((folder) => bundledModels(codex, folder))
    return this.models
  }

  private async write(models: readonly CatalogModel[]): Promise<string | null> {
    const { codex } = this
    if (!codex) return null
    const folder = await this.ownFolder()
    const hash = createHash('sha256').update(JSON.stringify(models)).digest('hex').slice(0, 32)
    const name = path.join(folder, `${hash}.json`)
    let file = this.files.get(name)
    if (!file) {
      // One at a time: each is tried in the same folder.
      const before = [...this.files.values()].map(({ written }) => written.catch(() => false))
      const written = Promise.all(before).then(() => writeCatalog(codex, folder, name, models))
      file = { written, threads: new Set(), opening: 0 }
      this.files.set(name, file)
    }
    file.opening++
    if (await file.written) return name
    file.opening--
    return null
  }
}

/** The windows of the threads of the Codex `launch` started. */
export function codexContextWindows(
  launch: CodexLaunch | null,
  log: (level: 'info' | 'warn', message: string) => void,
): CodexContextWindows {
  if (!launch) return new CodexContextWindows(null, async () => null, log)
  const { spec, env, platform, run } = launch
  return new CodexContextWindows(
    { command: spec.command, env: { ...env, ...spec.env }, platform, ...(run ? { run } : {}) },
    async () => (await fingerprintCodexCatalog(env, { platform, specEnv: spec.env })).catalogPath,
    log,
  )
}
