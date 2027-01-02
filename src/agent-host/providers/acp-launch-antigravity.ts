// Google Antigravity (`agy acp`) on a model API of the user's, through the gateway agy's own
// environment variables describe: its address, key, request headers and the models it offers. agy
// keeps no sign-in for a gateway, so the process needs none, and it is never sent the ACP
// `authenticate` for an API key, which would send its requests to Google instead. The process runs
// on a folder of its own that links only the user's sessions, so that nothing of the user's
// sign-in, settings or auth state is read or changed, and the file token storage keeps agy off the
// keychain entry the user's own sign-in lives in. The gateway reaches an address exactly when it
// ends in `/v1beta` for Gemini or `/v1` for OpenAI chat; any other goes through the protocol bridge.

import path from 'node:path'
import { agyTakesGateway, antigravityCatalogEffortLevels } from '@shared/agent-providers'
import { splitGeminiEndpoint } from '@shared/providers'
import {
  AGY_APP_DATA_DIRS,
  AGY_APP_DATA_DIR_FLAG,
  DEFAULT_AGY_APP_DATA_DIR,
  resolveAgyAppDataDirInGeminiDir,
} from '../acp/agy-store'
import type { ProviderProcessLaunch } from '../folder-connections'
import type { AcpProviderLaunch, AcpProviderLaunchInput, ProviderUserContext } from './acp-launch'
import {
  hasHeader,
  requireUser,
  startingEffort,
  trimSlashes,
  unsupported,
  withoutVersion,
} from './acp-launch-common'
import { PRIVATE_DIR_TOKEN, type PrivateRunMirror } from './private-run'

/** Maximum number of model entries agy retains from `AGY_LLM_GATEWAY_MODELS`. */
const AGY_GATEWAY_MAX_MODELS = 32

/** The folder agy takes with `--gemini-dir`, in the run's own folder. */
const GEMINI_FOLDER = 'gemini'

/**
 * Persistent parts of the selected agy store. Account files and settings beside these are not
 * linked. The WAL summary index is snapshotted and merged back, not linked alongside its WAL.
 */
const SESSION_DIRS: readonly string[] = [
  'conversations',
  'brain',
  'annotations',
  'implicit',
  'media_cas',
]

function sessionMirror(
  source: string,
  appDataDir: (typeof AGY_APP_DATA_DIRS)[number] = DEFAULT_AGY_APP_DATA_DIR,
): PrivateRunMirror {
  return {
    source,
    at: GEMINI_FOLDER,
    overlay: {},
    onlyIn: {
      '': ['config', 'skills', 'plugins', 'settings.json', 'AGENTS.md', 'GEMINI.md', appDataDir],
      [appDataDir]: SESSION_DIRS,
    },
    ensureDirs: SESSION_DIRS.map((dir) => `${appDataDir}/${dir}`),
    sqliteFiles: [`${appDataDir}/conversation_summaries.db`],
  }
}

/** Selects the existing session's store before opening any provider process. */
export async function scopeAgyProviderLaunch(
  launch: ProviderProcessLaunch,
  sessionId: string,
): Promise<ProviderProcessLaunch> {
  const { mirrors } = launch
  const gemini = mirrors?.find((mirror) => mirror.at === GEMINI_FOLDER)
  if (!mirrors || !gemini)
    throw new Error('Antigravity provider launch has no Gemini session mirror')
  const resolved = await resolveAgyAppDataDirInGeminiDir(sessionId, gemini.source, true)
  const appDataDir = AGY_APP_DATA_DIRS.find((store) => store === resolved)
  return appDataDir && appDataDir !== DEFAULT_AGY_APP_DATA_DIR
    ? {
        ...launch,
        args: [...(launch.args ?? []), AGY_APP_DATA_DIR_FLAG, appDataDir],
        mirrors: mirrors.map((mirror) =>
          mirror === gemini ? sessionMirror(gemini.source, appDataDir) : mirror,
        ),
      }
    : launch
}

/** The folder agy keeps its own files in for the account the session runs for. */
function geminiFolder(user: ProviderUserContext): string {
  const paths = user.platform === 'win32' ? path.win32 : path.posix
  return paths.join(user.configDir ?? user.home, '.gemini')
}

/**
 * How the gateway is given the provider's key: a bearer key is agy's own, and any other scheme goes
 * in a request header, with the provider's headers.
 */
function gatewayAuth(input: AcpProviderLaunchInput): {
  key: string
  headers: Record<string, string>
} {
  const headers: Record<string, string> = { ...input.headers }
  if (input.token === null || input.authKind === 'none') return { key: '', headers }
  // A Gemini endpoint takes its key as `x-goog-api-key`, which is not agy's bearer key.
  if (input.protocol === 'gemini') {
    if (!hasHeader(headers, 'x-goog-api-key')) headers['x-goog-api-key'] = input.token
    return { key: '', headers }
  }
  if (input.authKind === 'x-api-key') {
    if (!hasHeader(headers, 'x-api-key')) headers['x-api-key'] = input.token
    return { key: '', headers }
  }
  return { key: input.token, headers }
}

/**
 * Expands a catalog-backed model with >= 2 supported effort levels into `<id>-<level>` gateway
 * variants so agy groups them back under bare `<id>` and exposes `thought_level`. The starting
 * effort variant comes first so agy opens directly on that level while sorting choices canonically.
 */
function gatewayEffortVariants(
  modelId: string,
  rawEfforts: readonly string[] | undefined,
): { variants: string[]; startingVariant: string } | null {
  if (!rawEfforts || rawEfforts.length < 2) return null
  const catalog = antigravityCatalogEffortLevels(modelId)
  if (catalog.length < 2) return null
  const levels: string[] = []
  for (const raw of rawEfforts) {
    const level = raw.trim().toLowerCase()
    if (catalog.includes(level) && !levels.includes(level)) levels.push(level)
  }
  if (levels.length < 2) return null
  const start = startingEffort(levels) ?? levels[0]!
  const ordered = [start, ...levels.filter((level) => level !== start)]
  return {
    variants: ordered.map((level) => `${modelId}-${level}`),
    startingVariant: `${modelId}-${start}`,
  }
}

export function antigravity(input: AcpProviderLaunchInput): AcpProviderLaunch {
  let wire: 'genai' | 'openai'
  let url: string
  switch (input.protocol) {
    case 'gemini':
      wire = 'genai'
      // agy adds `/v1beta` to the address itself.
      url = splitGeminiEndpoint(input.baseUrl).base
      break
    case 'chat':
      wire = 'openai'
      // And `/v1/chat/completions`.
      url = withoutVersion(input.baseUrl)
      break
    default:
      return unsupported(input)
  }
  if (!agyTakesGateway(url)) {
    throw new Error('Antigravity takes a model API only over https, or over http on this computer')
  }
  // The models are one comma-separated list, so an id with a comma in it cannot be named.
  if (input.model.includes(',')) throw new Error('Antigravity cannot use a model id with a comma')
  const user = requireUser(input)
  // The model the session starts on comes first, and is the one its side requests use.
  const uniqueModels = [input.model, ...input.modelIds].filter(
    (id, index, all) => !id.includes(',') && all.indexOf(id) === index,
  )
  const rawEffortsFor = (id: string): readonly string[] | undefined =>
    input.modelEfforts && id in input.modelEfforts
      ? input.modelEfforts[id]
      : id === input.model
        ? input.efforts
        : undefined
  // Expand models with >= 2 catalog-supported effort levels into `<id>-<level>` variants while
  // omitting their bare id (mixing bare + variants disables agy's `thought_level` grouping). Stay
  // within agy's 32-entry list cap without splitting a model's variant group, and avoid colliding
  // with an explicit literal variant chosen as `input.model`.
  const gatewayModels: string[] = []
  let activeTierModel = input.model
  for (const id of uniqueModels) {
    const expanded = gatewayEffortVariants(id, rawEffortsFor(id))
    const collidesWithPrimary =
      expanded !== null && id !== input.model && expanded.variants.includes(input.model)
    const entries = expanded && !collidesWithPrimary ? expanded.variants : [id]
    const fresh = entries.filter((entry) => !gatewayModels.includes(entry))
    if (fresh.length === 0) continue
    if (gatewayModels.length > 0 && gatewayModels.length + fresh.length > AGY_GATEWAY_MAX_MODELS) {
      continue
    }
    if (id === input.model && expanded) {
      activeTierModel = expanded.startingVariant
    }
    gatewayModels.push(...fresh)
  }
  const { key, headers } = gatewayAuth(input)
  return {
    env: {
      AGY_LLM_GATEWAY_URL: trimSlashes(url),
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: wire,
      AGY_LLM_GATEWAY_MODELS: gatewayModels.join(','),
      AGY_LLM_GATEWAY_API_KEY: key,
      AGY_LLM_GATEWAY_HEADERS: JSON.stringify(headers),
      AGY_LLM_GATEWAY_TIER_PRO: activeTierModel,
      AGY_LLM_GATEWAY_TIER_FLASH: activeTierModel,
      AGY_LLM_GATEWAY_TIER_FLASH_LITE: activeTierModel,
      // An empty value is the same as none, which keeps the user's own gateway settings, a proxy
      // or certificates for one, from reaching this endpoint.
      AGY_LLM_GATEWAY_EXTRA_MODELS: '',
      AGY_LLM_GATEWAY_PROXY_URL: '',
      AGY_LLM_GATEWAY_CA_CERT: '',
      AGY_LLM_GATEWAY_CLIENT_CERT: '',
      AGY_LLM_GATEWAY_CLIENT_KEY: '',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    },
    args: ['--gemini-dir', path.posix.join(PRIVATE_DIR_TOKEN, GEMINI_FOLDER)],
    mirrors: [sessionMirror(geminiFolder(user))],
    acpModel: input.model,
  }
}
