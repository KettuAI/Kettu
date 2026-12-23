// `codex debug models` for tests: lists its own models, or those of the catalog the configuration in
// its `CODEX_HOME` names, and fails as Codex does on a catalog it cannot read.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { TextRing } from '../ring'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import type { CatalogModel } from '../codex/model-catalog'

export const BUNDLED: CatalogModel[] = [
  {
    slug: 'gpt-6-sol',
    display_name: 'GPT-6-Sol',
    context_window: 272_000,
    max_context_window: 872_000,
    effective_context_window_percent: 95,
    base_instructions: 'You are Codex.',
  },
  {
    slug: 'gpt-5.5',
    display_name: 'GPT-5.5',
    context_window: 272_000,
    max_context_window: 272_000,
    effective_context_window_percent: 95,
    base_instructions: 'You are Codex.',
  },
]

export class FakeCodexCli {
  readonly runs: ProgramOptions[] = []
  models = BUNDLED
  /** `none`: has no `debug models`. `bundled`: lists its models but reads no catalog. */
  knows: 'catalogs' | 'bundled' | 'none' = 'catalogs'

  readonly run = async (options: ProgramOptions): Promise<ProgramRun> => {
    this.runs.push(options)
    const listed = await this.list(options).catch(() => null)
    return {
      code: listed ? 0 : 1,
      signal: null,
      timedOut: false,
      aborted: false,
      output: new TextRing(64),
      stdout: listed ? JSON.stringify({ models: listed }) : '',
    }
  }

  private async list({ args, env }: ProgramOptions): Promise<CatalogModel[] | null> {
    if (this.knows === 'none' || args[0] !== 'debug' || args[1] !== 'models') return null
    if (args.includes('--bundled') || this.knows === 'bundled') return this.models
    const config = parseToml(await readFile(path.join(env.CODEX_HOME!, 'config.toml'), 'utf8')) as {
      model_catalog_json: string
    }
    const { models } = JSON.parse(await readFile(config.model_catalog_json, 'utf8')) as {
      models: CatalogModel[]
    }
    return models.every((model) => model.display_name && model.base_instructions) ? models : null
  }
}
