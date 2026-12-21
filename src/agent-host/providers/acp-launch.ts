// What each plain ACP harness takes to run one session on a model provider: its own environment
// variables and flags, or a config file of Kettu's own for the process (`files`), which holds the
// endpoint and request headers. The key goes in the environment whenever the harness reads it from
// there, never in the arguments, and a file or variable the harness would read from the user's
// own folders is never written. A provider the harness cannot carry exactly, with an auth scheme
// or headers it has no setting for, reaches it through the protocol bridge instead and arrives
// here as a bearer key with no headers.

import { stringify as stringifyToml } from '@decimalturn/toml-patch'
import type { Platform } from '@shared/platform'
import {
  splitGeminiEndpoint,
  type ProviderAuthKind,
  type ProviderProtocol,
} from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import type { Env } from '../find-command'
import { antigravity } from './acp-launch-antigravity'
import { KEYLESS, trimSlashes, unsupported } from './acp-launch-common'
import { buildConfigLaunch } from './acp-launch-configs'
import { hermes } from './acp-launch-hermes'
import { buildHomeLaunch } from './acp-launch-homes'
import { buildSettingsLaunch } from './acp-launch-settings'
import type { ProviderDaemon } from './hermes-gateway'
import { PRIVATE_DIR_TOKEN, type PrivateRunCheck, type PrivateRunMirror } from './private-run'

/** What a builder needs to find the user's own folders of a harness that is given a mirror of one. */
export interface ProviderUserContext {
  home: string
  /** The agent's own environment, with its configuration variables. */
  env: Env
  platform: Platform
  /** The folder the agent's configuration lives in, as the harness resolves it; null when unknown. */
  configDir: string | null
}

export interface AcpProviderLaunchInput {
  harnessId: HarnessId
  protocol: ProviderProtocol
  baseUrl: string
  token: string | null
  model: string
  headers: Readonly<Record<string, string>>
  /** The enabled models of the provider, for a harness that lists its own. */
  modelIds: readonly string[]
  /** The most the model writes in one answer, when known. */
  maxOutputTokens: number | null
  contextWindow: number | null
  /** How the endpoint takes its key, for a harness that sends more than one scheme; bearer when absent. */
  authKind?: ProviderAuthKind
  /** The effort levels the model takes on this harness; none when absent. */
  efforts?: readonly string[]
  /** Per-model effort levels for harnesses that declare multiple models; falls back to `efforts` for `model`. */
  modelEfforts?: Readonly<Record<string, readonly string[]>>
  user?: ProviderUserContext
}

export interface AcpProviderLaunch {
  env: Record<string, string>
  /** Before the harness's own launch arguments, where a flag must come ahead of its subcommand. */
  argsBefore?: string[]
  args?: string[]
  /** Files for the process's private folder, by path relative to it. */
  files?: Record<string, string>
  /** Mirrors of the user's own folders in the private folder, with the files this launch overlays. */
  mirrors?: PrivateRunMirror[]
  /** Files of the user's that the start is refused over, since they would send the session elsewhere. */
  checks?: PrivateRunCheck[]
  /** The model to select over ACP once a session opens, when the launch cannot name it. */
  acpModel?: string
  /** A process the harness starts on its own and leaves running, which the session stops as it ends. */
  daemon?: ProviderDaemon
}

/** The host, path prefix, and query string that Goose joins its own paths to. */
function hostAndPrefix(baseUrl: string): { host: string; prefix: string; search: string } {
  const url = new URL(baseUrl)
  return {
    host: url.origin,
    prefix: url.pathname.replace(/^\/+|\/+$/g, ''),
    search: url.search,
  }
}

function jsonString(value: string): string {
  // JSON strings are valid double-quoted YAML scalars.
  return JSON.stringify(value)
}

function goose(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const key = input.token ?? KEYLESS
  const env: Record<string, string> = { GOOSE_MODEL: input.model }
  switch (input.protocol) {
    case 'chat':
    case 'responses': {
      const { host, prefix, search } = hostAndPrefix(input.baseUrl)
      if (
        search &&
        (search.endsWith('/') ||
          (input.protocol === 'chat' && search.toLowerCase().includes('/responses')))
      ) {
        throw new Error(
          `goose cannot preserve this query string on a ${input.protocol} endpoint directly`,
        )
      }
      const tail = input.protocol === 'chat' ? 'chat/completions' : 'responses'
      const joined = [prefix, tail].filter(Boolean).join('/')
      // Goose classifies a bare `responses?...` (without leading `/` and not ending in `responses`)
      // as non-Responses; a leading `/` preserves `contains("/responses")` while resolving identically.
      const pathPart = input.protocol === 'responses' && !prefix && search ? `/${joined}` : joined
      return {
        env: {
          ...env,
          GOOSE_PROVIDER: 'openai',
          OPENAI_HOST: host,
          // Without a path of its own, Goose sends models named like GPT-5 to the Responses API.
          // Query parameters stay on `OPENAI_BASE_PATH`, which Goose resolves via `Url::join`.
          OPENAI_BASE_PATH: `${pathPart}${search}`,
          OPENAI_API_KEY: key,
          // Always set, so headers from the user's shell never go to this endpoint.
          OPENAI_CUSTOM_HEADERS: Object.entries(input.headers)
            .map(([name, value]) => `${name}=${value}`)
            .join(','),
        },
      }
    }
    case 'anthropic': {
      // Goose joins `v1/messages` to `ANTHROPIC_HOST` with `Url::join`, which drops query strings.
      if (new URL(input.baseUrl).search) {
        throw new Error('goose cannot pass query parameters on an anthropic endpoint directly')
      }
      return {
        env: {
          ...env,
          GOOSE_PROVIDER: 'anthropic',
          ANTHROPIC_HOST: trimSlashes(input.baseUrl),
          ANTHROPIC_API_KEY: key,
        },
      }
    }
    case 'gemini': {
      // Goose joins `v1beta/models/...` to `GOOGLE_HOST` with `Url::join`, which drops query strings.
      if (new URL(input.baseUrl).search) {
        throw new Error('goose cannot pass query parameters on a gemini endpoint directly')
      }
      return {
        env: {
          ...env,
          GOOSE_PROVIDER: 'google',
          GOOGLE_HOST: splitGeminiEndpoint(input.baseUrl).base,
          GOOGLE_API_KEY: key,
        },
      }
    }
  }
}

const FAST_AGENT_CONFIG = 'fastagent.config.yaml'
const FAST_AGENT_DEFAULT_MAX_TOKENS = 8192

function fastAgent(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const key = input.token ?? KEYLESS
  let model: string
  let section: string
  let keyVariable: string
  switch (input.protocol) {
    case 'chat':
      model = `generic.${input.model}`
      section = 'generic'
      keyVariable = 'GENERIC_API_KEY'
      break
    case 'responses':
      model = `responses.${input.model}`
      section = 'openai'
      keyVariable = 'OPENAI_API_KEY'
      break
    case 'anthropic':
      // Without a limit of its own for the model, Anthropic's SDK refuses to send the request.
      model = `anthropic.${input.model}?max_tokens=${input.maxOutputTokens ?? FAST_AGENT_DEFAULT_MAX_TOKENS}`
      section = 'anthropic'
      keyVariable = 'ANTHROPIC_API_KEY'
      break
    default:
      return unsupported(input)
  }
  const lines = [
    `default_model: ${jsonString(model)}`,
    `${section}:`,
    `  base_url: ${jsonString(input.baseUrl)}`,
  ]
  if (input.protocol === 'responses') lines.push('  transport: sse')
  const headers = Object.entries(input.headers)
  if (headers.length > 0) {
    lines.push('  default_headers:')
    for (const [name, value] of headers) lines.push(`    ${jsonString(name)}: ${jsonString(value)}`)
  }
  return {
    // Its settings file outranks the environment, and a folder's or the user's own file would
    // send this key to another endpoint, so the one given by path is the only one it reads.
    env: { FAST_AGENT_MODEL: model, [keyVariable]: key },
    args: ['--config-path', `${PRIVATE_DIR_TOKEN}/${FAST_AGENT_CONFIG}`],
    files: { [FAST_AGENT_CONFIG]: `${lines.join('\n')}\n` },
  }
}

const CODEWHALE_CONFIG = 'config.toml'
const CODEWHALE_KEY_VARIABLE = 'KETTU_PROVIDER_KEY'

function codewhale(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const entry: Record<string, unknown> = {
    base_url: input.baseUrl,
    api_key_env: CODEWHALE_KEY_VARIABLE,
    model: input.model,
    ...(Object.keys(input.headers).length > 0 ? { http_headers: { ...input.headers } } : {}),
  }
  let config: Record<string, unknown>
  switch (input.protocol) {
    case 'chat':
    case 'responses':
      config = {
        provider: 'kettu',
        providers: {
          kettu: {
            kind: 'openai-compatible',
            ...entry,
            ...(input.protocol === 'responses' ? { wire: 'responses' } : {}),
          },
        },
      }
      break
    case 'anthropic':
      config = { provider: 'anthropic', providers: { anthropic: entry } }
      break
    default:
      return unsupported(input)
  }
  return {
    env: {
      CODEWHALE_CONFIG_PATH: `${PRIVATE_DIR_TOKEN}/${CODEWHALE_CONFIG}`,
      [CODEWHALE_KEY_VARIABLE]: input.token ?? KEYLESS,
    },
    files: { [CODEWHALE_CONFIG]: `${stringifyToml(config)}\n` },
  }
}

function poolside(input: AcpProviderLaunchInput): AcpProviderLaunch {
  if (input.protocol !== 'chat') return unsupported(input)
  return {
    env: {
      POOLSIDE_STANDALONE_BASE_URL: input.baseUrl,
      POOLSIDE_API_KEY: input.token ?? KEYLESS,
      POOLSIDE_STANDALONE_MODEL: input.model,
      ...(input.contextWindow
        ? { POOLSIDE_STANDALONE_CONTEXT_LENGTH: String(input.contextWindow) }
        : {}),
    },
  }
}

function dirac(input: AcpProviderLaunchInput): AcpProviderLaunch {
  // Its Anthropic and Google providers replace a model outside their lists, so only the OpenAI
  // compatible one takes a provider's own model names.
  if (input.protocol !== 'chat') return unsupported(input)
  return {
    env: {
      DIRAC_PROVIDER: 'openai',
      DIRAC_MODEL: input.model,
      DIRAC_API_KEY: input.token ?? KEYLESS,
      DIRAC_BASE_URL: input.baseUrl,
    },
  }
}

function sigit(input: AcpProviderLaunchInput): AcpProviderLaunch {
  if (input.protocol !== 'chat') return unsupported(input)
  return {
    env: {
      OPENAI_BASE_URL: input.baseUrl,
      OPENAI_API_KEY: input.token ?? KEYLESS,
      SIGIT_MODEL: input.model,
    },
  }
}

function glm(input: AcpProviderLaunchInput): AcpProviderLaunch {
  if (input.protocol !== 'chat') return unsupported(input)
  const models = [...new Set([input.model, ...input.modelIds])].filter((id) => !id.includes(','))
  return {
    env: {
      Z_AI_API_KEY: input.token ?? KEYLESS,
      ACP_GLM_BASE_URL: input.baseUrl,
      ACP_GLM_MODEL: input.model,
      ACP_GLM_AVAILABLE_MODELS: models.join(','),
    },
  }
}

function deepagents(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const key = input.token ?? KEYLESS
  switch (input.protocol) {
    case 'anthropic':
      return {
        env: { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: input.baseUrl },
        args: ['--model', `anthropic:${input.model}`],
      }
    case 'responses':
      return {
        env: { OPENAI_API_KEY: key, OPENAI_BASE_URL: input.baseUrl },
        args: ['--model', `openai:${input.model}`],
      }
    default:
      return unsupported(input)
  }
}

/** The launch for a plain ACP harness on a provider, or null for a harness that is not one. */
export function buildAcpProviderLaunch(input: AcpProviderLaunchInput): AcpProviderLaunch | null {
  switch (input.harnessId) {
    case 'goose':
      return goose(input)
    case 'fast-agent':
      return fastAgent(input)
    case 'codewhale':
      return codewhale(input)
    case 'poolside':
      return poolside(input)
    case 'dirac':
      return dirac(input)
    case 'sigit':
      return sigit(input)
    case 'glm':
      return glm(input)
    case 'deepagents':
      return deepagents(input)
    case 'antigravity':
      return antigravity(input)
    case 'hermes':
      return hermes(input)
    default:
      return buildConfigLaunch(input) ?? buildSettingsLaunch(input) ?? buildHomeLaunch(input)
  }
}
