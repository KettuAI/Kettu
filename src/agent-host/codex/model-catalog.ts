// Model catalogs for Codex. `model_context_window` only lowers the window of a model below the
// maximum Codex knows, and one it does not know counts as 272,000 tokens. A `model_catalog_json`
// file replaces all of Codex's models for a thread, so it holds those too.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { stringify as stringifyToml } from '@decimalturn/toml-patch'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from '../adapter-install'
import { deleteEnv, type Env } from '../find-command'
import { UNKNOWN_MODEL_PROMPT } from './unknown-model-prompt'

/** A context window for a model a provider serves. */
export interface CodexWindow {
  tokens: number
  /** It comes from public model data; neither the user nor the provider said it. */
  guessed: boolean
}

export interface CodexProgram {
  command: string
  env: Env
  platform: Platform
  /** Tests pass their own. */
  run?(options: ProgramOptions): Promise<ProgramRun>
}

export interface CatalogModel {
  slug: string
  context_window?: number | null
  max_context_window?: number | null
  effective_context_window_percent?: number
  [field: string]: unknown
}

const TIMEOUT_MS = 10_000
/** The share of a window Codex uses, unless the model says another. */
const USABLE_PERCENT = 95

/** Kettu's folder for the catalogs a `config.toml` names, by which they are told from the user's. */
export const CODEX_CATALOG_FOLDER = 'codex-model-catalogs'

export function isKettuCatalog(value: unknown): value is string {
  return typeof value === 'string' && value.split(/[\\/]/).at(-2) === CODEX_CATALOG_FOLDER
}

/** Puts `file` in a Codex configuration, or takes Kettu's out for null. The user's own stays. */
export function setCatalog(config: Record<string, unknown>, file: string | null): void {
  const current = config.model_catalog_json
  if (current !== undefined && !isKettuCatalog(current)) return
  if (file) config.model_catalog_json = file
  else delete config.model_catalog_json
}

/** What Codex assumes of a model it does not know; its fallback in models-manager/src/model_info.rs. */
function unknownModel(slug: string): CatalogModel {
  return {
    slug,
    display_name: slug,
    supported_reasoning_levels: [],
    shell_type: 'unified_exec',
    visibility: 'none',
    supported_in_api: true,
    priority: 99,
    include_apps_usage_instructions: false,
    support_verbosity: false,
    truncation_policy: { mode: 'bytes', limit: 10_000 },
    effective_context_window_percent: USABLE_PERCENT,
    experimental_supported_tools: [],
    base_instructions: UNKNOWN_MODEL_PROMPT,
  }
}

function longestPrefix(slug: string, models: readonly CatalogModel[]): CatalogModel | null {
  let best: CatalogModel | null = null
  for (const model of models) {
    if (slug.startsWith(model.slug) && model.slug.length > (best?.slug.length ?? 0)) best = model
  }
  return best
}

/** The model whose metadata Codex takes for `slug`: `gpt-5.5` also for `openai/gpt-5.5-latest`. */
export function knownModel(slug: string, models: readonly CatalogModel[]): CatalogModel | null {
  const suffix = /^[A-Za-z0-9_-]+\/([^/]+)$/.exec(slug)?.[1]
  return longestPrefix(slug, models) ?? (suffix ? longestPrefix(suffix, models) : null)
}

/** Whether the window of a model Codex knows stands: public data knows Codex's models less well. */
export function keepsOwnWindow(
  models: readonly CatalogModel[] | null,
  slug: string,
  window: CodexWindow,
): boolean {
  return window.guessed && models !== null && knownModel(slug, models) !== null
}

/** `models` with `slug` at `window`, or null where `model_context_window` does as much alone. */
export function modelsWithWindow(
  models: readonly CatalogModel[],
  slug: string,
  window: CodexWindow,
): CatalogModel[] | null {
  if (keepsOwnWindow(models, slug, window)) return null
  const known = knownModel(slug, models)
  const max = known?.max_context_window
  if (known && (typeof max !== 'number' || window.tokens <= max)) return null
  const entry: CatalogModel = {
    ...(known ?? unknownModel(slug)),
    slug,
    context_window: window.tokens,
    max_context_window: window.tokens,
  }
  return [...models.filter((model) => model.slug !== slug), entry]
}

/** The window Codex reports for a model given `tokens`: it keeps a part for its own use. */
export function usableWindow(
  tokens: number,
  slug: string,
  models: readonly CatalogModel[] | null,
): number {
  const known = models ? knownModel(slug, models) : null
  return Math.floor((tokens * (known?.effective_context_window_percent ?? USABLE_PERCENT)) / 100)
}

export function parseCatalog(text: string): CatalogModel[] | null {
  try {
    const { models } = JSON.parse(text) as { models?: unknown }
    const valid =
      Array.isArray(models) &&
      models.length > 0 &&
      models.every((model) => typeof (model as CatalogModel | null)?.slug === 'string')
    return valid ? (models as CatalogModel[]) : null
  } catch {
    return null
  }
}

/** The models of the catalog at `file`, which replace Codex's own; null for none that is valid. */
export async function readCatalog(file: string | null): Promise<CatalogModel[] | null> {
  return file ? parseCatalog(await readFile(file, 'utf8').catch(() => '')) : null
}

/** `codex debug models` in a home of its own, which has none of the user's configuration. */
async function listModels(
  codex: CodexProgram,
  home: string,
  args: readonly string[] = [],
): Promise<CatalogModel[] | null> {
  const env: Env = { ...codex.env }
  deleteEnv(env, 'CODEX_HOME', codex.platform)
  const run = await (codex.run ?? runProgram)({
    program: codex.command,
    args: ['debug', 'models', ...args],
    cwd: home,
    env: { ...env, CODEX_HOME: home },
    platform: codex.platform,
    timeoutMs: TIMEOUT_MS,
  })
  return run.code === 0 ? parseCatalog(run.stdout) : null
}

/** The models Codex brings with it; null for a version that cannot list them. */
export async function bundledModels(
  codex: CodexProgram,
  folder: string,
): Promise<CatalogModel[] | null> {
  const home = path.join(folder, 'home')
  await mkdir(home, { recursive: true, mode: 0o700 })
  return listModels(codex, home, ['--bundled'])
}

/**
 * Writes a catalog to `file` once this Codex has read it as meant, for a file Codex cannot read
 * keeps it from starting a thread. False leaves `file` as it was.
 */
export async function writeCatalog(
  codex: CodexProgram,
  folder: string,
  file: string,
  models: readonly CatalogModel[],
  put: (file: string, text: string) => Promise<void> = (target, text) =>
    writeFile(target, text, { mode: 0o600 }),
): Promise<boolean> {
  const home = path.join(folder, 'check')
  await mkdir(home, { recursive: true, mode: 0o700 })
  const text = JSON.stringify({ models })
  const trial = path.join(home, 'models.json')
  await writeFile(trial, text, { mode: 0o600 })
  // In the file, since a path in an argument would need quotes that cmd.exe takes apart.
  await writeFile(path.join(home, 'config.toml'), stringifyToml({ model_catalog_json: trial }))
  const read = await listModels(codex, home)
  const same = (model: CatalogModel): boolean =>
    read?.some(
      (item) =>
        item.slug === model.slug &&
        (item.context_window ?? null) === (model.context_window ?? null),
    ) ?? false
  if (!models.every(same)) return false
  await put(file, text)
  return true
}
