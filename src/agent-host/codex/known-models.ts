// Which models Codex knows, so that clients can tell where its own context window stands over one
// from public model data. A session finds that out for itself, in `context-windows.ts`.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { harnessOf, type AgentId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { ProviderModel } from '@shared/providers'
import type { Env } from '../find-command'
import {
  bundledModels,
  isKettuCatalog,
  keepsOwnWindow,
  readCatalog,
  type CatalogModel,
  type CodexProgram,
} from './model-catalog'
import { fingerprintCodexCatalog } from './originator'

/** The same Codex is not asked again within this. */
const FRESH_MS = 10_000

export interface CodexKnownModelsDeps {
  platform: Platform
  agents(): AgentPrograms | undefined
  /** Whether a provider has a model whose length is from public data. */
  wanted(): boolean
  /** Codex knows other models than it did. */
  changed(): void
  now(): number
  /** Tests pass their own. */
  run?: CodexProgram['run']
}

/** The agents of this computer, of which Codex is one or not. */
export interface AgentPrograms {
  ids(): readonly AgentId[]
  isDisabled(agentId: AgentId): boolean
  harnessProgram(agentId: AgentId): Promise<{ program: string; env: Env } | null>
}

export class CodexKnownModels {
  private models: CatalogModel[] | null = null
  private read = { of: '', at: 0 }
  private last: Promise<void> = Promise.resolve()

  constructor(private readonly deps: CodexKnownModelsDeps) {}

  /** Whether Codex runs `model` with a window of its own instead of the one it has here. */
  keepsWindow({ id, contextWindow, contextFilled }: ProviderModel): boolean {
    if (!contextFilled || contextWindow === null) return false
    return keepsOwnWindow(this.models, id, { tokens: contextWindow, guessed: true })
  }

  /** Asks the installed Codex; without one that is on, none of its models are known. */
  refresh(): Promise<void> {
    this.last = this.last.then(() => this.ask()).catch(() => {})
    return this.last
  }

  private async ask(): Promise<void> {
    const { platform, run, now } = this.deps
    const agents = this.deps.agents()
    if (!agents || !this.deps.wanted()) return
    const agentId = agents.ids().find((id) => harnessOf(id) === 'codex' && !agents.isDisabled(id))
    const found = agentId ? await agents.harnessProgram(agentId) : null
    if (!found) {
      this.read = { of: '', at: 0 }
      this.take(null)
      return
    }
    const { program, env } = found
    const { catalogPath } = await fingerprintCodexCatalog(env, { platform })
    // Kettu's own catalog holds what Codex brings and the model it was written for.
    const own = catalogPath && !isKettuCatalog(catalogPath) ? catalogPath : null
    const of = JSON.stringify([program, own])
    if (of === this.read.of && now() - this.read.at < FRESH_MS) return
    this.read = { of, at: now() }
    const codex: CodexProgram = { command: program, env, platform, ...(run ? { run } : {}) }
    this.take((await readCatalog(own)) ?? (await listBundled(codex)))
  }

  private take(models: CatalogModel[] | null): void {
    const slugs = (list: CatalogModel[] | null) => list?.map((model) => model.slug).join('\n') ?? ''
    const same = slugs(models) === slugs(this.models)
    this.models = models
    if (!same) this.deps.changed()
  }
}

async function listBundled(codex: CodexProgram): Promise<CatalogModel[] | null> {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-codex-known-'))
  try {
    return await bundledModels(codex, folder)
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}
