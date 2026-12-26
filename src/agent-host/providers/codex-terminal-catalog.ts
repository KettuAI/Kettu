// The model catalog of a Codex that runs in a terminal with a provider Kettu wrote to its
// configuration. The file is in Kettu's folder, and stays there while the configuration names it:
// Codex does not start with one that is missing.

import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml, patch as patchToml } from '@decimalturn/toml-patch'
import type { AgentId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { SealedConfigBackups } from '../config-backup'
import {
  CODEX_CATALOG_FOLDER,
  bundledModels,
  isKettuCatalog,
  keepsOwnWindow,
  modelsWithWindow,
  setCatalog,
  writeCatalog,
  type CodexProgram,
  type CodexWindow,
} from '../codex/model-catalog'
import type { Env } from '../find-command'
import { isObject, writeTextAtomic } from '../settings-file'
import {
  terminalConfigPath,
  writeTerminalProviderConfig,
  type TerminalConfigContext,
  type TerminalWriteParams,
} from './adapters'
import type { TerminalCodexWindow } from './binding-window'

export interface CodexTerminalCatalogsDeps {
  userDataPath: string
  platform: Platform
  programOf(agentId: AgentId): Promise<{ program: string; env: Env } | null>
  /** Tests pass their own. */
  run?: CodexProgram['run']
}

export class CodexTerminalCatalogs {
  private readonly last = new Map<AgentId, Promise<unknown>>()

  private readonly folder: string

  constructor(private readonly deps: CodexTerminalCatalogsDeps) {
    this.folder = path.join(deps.userDataPath, CODEX_CATALOG_FOLDER)
  }

  /** `writeTerminalProviderConfig` for Codex, with the catalog the provider's model needs. */
  writeConfig(params: TerminalWriteParams): ReturnType<typeof writeTerminalProviderConfig> {
    return this.inTurn(params.agentId, async () => {
      let file: string | null = null
      const result = await writeTerminalProviderConfig({
        ...params,
        codexWindow: async (model, window) => {
          const written = await this.write(params.agentId, model, window)
          file = written.catalog
          return written
        },
      })
      if (!file) await this.drop(params.agentId)
      return result
    })
  }

  /** Only once no configuration names it. */
  remove(agentId: AgentId): Promise<void> {
    return this.inTurn(agentId, () => this.drop(agentId))
  }

  /** Brings the catalog the configuration names up to the installed Codex, or takes it out. */
  refresh(
    ctx: TerminalConfigContext,
    backups: Pick<SealedConfigBackups, 'writeFile'>,
  ): Promise<void> {
    return this.inTurn(ctx.agentId, () => this.renew(ctx, backups))
  }

  private inTurn<T>(agentId: AgentId, task: () => Promise<T>): Promise<T> {
    const next = (this.last.get(agentId) ?? Promise.resolve()).then(task, task)
    this.last.set(agentId, next)
    return next
  }

  /** Writes the catalog that gives `model` its window, where Codex needs and takes one. */
  private async write(
    agentId: AgentId,
    model: string,
    window: CodexWindow | null,
  ): Promise<TerminalCodexWindow> {
    const found = window && (await this.deps.programOf(agentId))
    if (!window || !found) return { catalog: null, keepsOwn: false }
    const codex: CodexProgram = {
      command: found.program,
      env: found.env,
      platform: this.deps.platform,
      ...(this.deps.run ? { run: this.deps.run } : {}),
    }
    const folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-codex-terminal-'))
    try {
      const known = await bundledModels(codex, folder)
      const keepsOwn = keepsOwnWindow(known, model, window)
      const models = known && modelsWithWindow(known, model, window)
      if (!models) return { catalog: null, keepsOwn }
      const file = this.fileOf(agentId)
      const written = await writeCatalog(codex, folder, file, models, async (target, text) => {
        // Codex restarts for a catalog that changed.
        if ((await readFile(target, 'utf8').catch(() => null)) === text) return
        await mkdir(this.folder, { recursive: true, mode: 0o700 })
        await writeTextAtomic(target, text)
      })
      return { catalog: written ? file : null, keepsOwn }
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => {})
    }
  }

  private async drop(agentId: AgentId): Promise<void> {
    await rm(this.fileOf(agentId), { force: true })
  }

  private async renew(
    ctx: TerminalConfigContext,
    backups: Pick<SealedConfigBackups, 'writeFile'>,
  ): Promise<void> {
    const { agentId } = ctx
    const configFile = terminalConfigPath(ctx)
    if (!configFile) return
    const config = parseConfig(await readFile(configFile, 'utf8').catch(() => ''))
    if (!config || !isKettuCatalog(config.model_catalog_json)) return
    const { model, model_context_window: tokens } = config
    const file =
      typeof model === 'string' && typeof tokens === 'number'
        ? (await this.write(agentId, model, { tokens, guessed: false })).catalog
        : null
    if (file === config.model_catalog_json) return
    // Codex is not found, as while it updates: a catalog that is there still serves it.
    if (!file && !(await this.deps.programOf(agentId)) && (await exists(this.fileOf(agentId)))) {
      return
    }
    await backups.writeFile({
      agentId,
      file: configFile,
      reason: file ? 'write' : 'clear',
      nextText: (before) => {
        const next = parseConfig(before ?? '')
        if (!before || !next || !isKettuCatalog(next.model_catalog_json)) return null
        setCatalog(next, file)
        return patchToml(before, next)
      },
    })
    if (!file) await this.drop(agentId)
  }

  private fileOf(agentId: AgentId): string {
    return path.join(this.folder, `${agentId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
  }
}

function parseConfig(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = parseToml(text)
    return isObject(parsed) ? { ...parsed } : null
  } catch {
    return null
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    (info) => info.isFile(),
    () => false,
  )
}
