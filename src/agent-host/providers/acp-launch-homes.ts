// The harnesses that keep their sign-in, sessions and settings in one folder of their own and take
// a model provider from the environment or from a file there. The session gets a mirror of the
// user's folder, so its sessions stay in reach, in which the files that hold a sign-in are left out
// and the one that carries the provider is a copy with it added; the user's files are only read.
// The key stays in the environment, or is a reference the harness expands, wherever the harness
// reads one.

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { KIMI_KETTU_MODEL } from '@shared/agent-providers'
import { splitGeminiEndpoint } from '@shared/providers'
import type { AcpProviderLaunch, AcpProviderLaunchInput } from './acp-launch'
import {
  hasHeader,
  KEY_VARIABLE,
  keyed,
  keyOf,
  loopbackBypass,
  requireUser,
  secretVariable,
  startingEffort,
  tomlKey,
  tomlValue,
  trimSlashes,
  unsupported,
  withVersion,
  withoutVersion,
} from './acp-launch-common'
import { layered } from './config-merge'
import { PRIVATE_DIR_TOKEN } from './private-run'

// ---------------------------------------------------------------------------------------------
// GitHub Copilot CLI: its own provider variables, which take one model for the process and no
// sign-in. Whatever the user's environment holds of them is replaced, since a variable the launch
// leaves alone wins over it, and the mirror leaves out `config.json`, which holds the sign-in the
// harness rewrites, so that the provider process has none.

const COPILOT_HOME_FOLDER = 'home'

/** What the provider variables of the user's own environment would otherwise set instead. */
const COPILOT_CLEARED = [
  'COPILOT_PROVIDER_BEARER_TOKEN',
  'COPILOT_PROVIDER_API_KEY_COMMAND',
  'COPILOT_PROVIDERS_CONFIG',
  'COPILOT_PROVIDER_MODEL_ID',
  'COPILOT_PROVIDER_WIRE_MODEL',
  'COPILOT_PROVIDER_TRANSPORT',
  'COPILOT_PROVIDER_MAX_PROMPT_TOKENS',
  'COPILOT_PROVIDER_MAX_OUTPUT_TOKENS',
  'COPILOT_PROVIDER_VISION',
  'COPILOT_PROVIDER_AZURE_API_VERSION',
  // A GitHub sign-in of the user's own, which it would contact GitHub for at every start.
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'COPILOT_GITHUB_TOKEN',
  'COPILOT_OFFLINE',
] as const

function copilot(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  const hasKey = keyed(input)
  const env: Record<string, string> = Object.fromEntries(COPILOT_CLEARED.map((name) => [name, '']))
  const headers: Record<string, string> = { ...input.headers }
  switch (input.protocol) {
    case 'chat':
    case 'responses':
      env.COPILOT_PROVIDER_TYPE = 'openai'
      env.COPILOT_PROVIDER_WIRE_API = input.protocol === 'chat' ? 'completions' : 'responses'
      env.COPILOT_PROVIDER_BASE_URL = trimSlashes(input.baseUrl)
      // It sends a bearer key; the other scheme is a header of the provider's own.
      if (hasKey && input.authKind === 'x-api-key') headers['x-api-key'] = keyOf(input)
      else if (hasKey) env.COPILOT_PROVIDER_API_KEY = keyOf(input)
      break
    case 'anthropic':
      env.COPILOT_PROVIDER_TYPE = 'anthropic'
      // It adds `/v1/messages` to the base.
      env.COPILOT_PROVIDER_BASE_URL = withoutVersion(input.baseUrl)
      // A key it sends as `x-api-key`, or as a bearer token on its own.
      if (hasKey && input.authKind === 'x-api-key') env.COPILOT_PROVIDER_API_KEY = keyOf(input)
      else if (hasKey) env.COPILOT_PROVIDER_BEARER_TOKEN = keyOf(input)
      break
    default:
      return unsupported(input)
  }
  // Always set, so headers from the user's shell never go to this endpoint.
  env.COPILOT_PROVIDER_HEADERS = Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n')
  if (input.contextWindow) env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS = String(input.contextWindow)
  if (input.maxOutputTokens) env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS = String(input.maxOutputTokens)
  return {
    env: {
      ...env,
      // It needs the model named, and takes none from the process's arguments.
      COPILOT_MODEL: input.model,
      COPILOT_HOME: `${PRIVATE_DIR_TOKEN}/${COPILOT_HOME_FOLDER}`,
      // Or it checks GitHub for a version at every start, and would run one it downloaded.
      COPILOT_AUTO_UPDATE: 'false',
      COPILOT_TELEMETRY_DISABLED: 'true',
      ...loopbackBypass(input),
    },
    mirrors: [
      {
        source: user.configDir ?? path.join(user.home, '.copilot'),
        at: COPILOT_HOME_FOLDER,
        // A copy, which is the file the harness changes when it trusts a folder.
        overlay: {
          // Its reasoning effort would reach every request of a model that never asked for one.
          'settings.json': layered('json', (own) =>
            Object.fromEntries(Object.entries(own).filter(([name]) => name !== 'effortLevel')),
          ),
        },
        keepOut: ['config.json', 'logs'],
      },
    ],
    acpModel: input.model,
  }
}

// ---------------------------------------------------------------------------------------------
// Grok Build: its `[model.<key>]` tables, which only its own `config.toml` takes, so the session
// gets a mirror of its folder with a copy of that file with the model appended. The sign-in files
// and its lock files, which a link would pass on to the user's, are left out, and the models of
// the session and its title are pinned in its overlay, or the title, which holds the first
// prompt, would go to whichever model the user's own file names.

const GROK_HOME_FOLDER = 'home'
const GROK_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh']
const GROK_BACKENDS = {
  chat: 'chat_completions',
  responses: 'responses',
  anthropic: 'messages',
} as const
/** What the user keeps in the folder that is theirs, not the sign-in's or the harness's own. */
const GROK_LINKED = [
  'sessions',
  'memory-v2',
  'skills',
  'plugins',
  'agents',
  'hooks',
  'rules',
  'personas',
  'workflows',
  'pager.toml',
  'trusted_folders.toml',
  'keybindings.toml',
  'sandbox.toml',
  'requirements.toml',
  'mcp_credentials.json',
]

function grok(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  if (input.protocol === 'gemini') return unsupported(input)
  const hasKey = keyed(input)
  const variable = secretVariable()
  // A name no table of the user's can share.
  const key = `kettu-${randomBytes(4).toString('hex')}`
  const efforts = (input.efforts ?? []).filter((level) => GROK_EFFORT_LEVELS.includes(level))
  // Its messages backend names no API version, which an Anthropic endpoint asks for.
  const headers: Record<string, string> = {
    ...(input.protocol === 'anthropic' && !hasHeader(input.headers, 'anthropic-version')
      ? { 'anthropic-version': '2023-06-01' }
      : {}),
    ...input.headers,
  }
  const model: Record<string, unknown> = {
    model: input.model,
    name: input.model,
    // The requests are made to this address with the path of the backend added.
    base_url:
      input.protocol === 'anthropic' ? withVersion(input.baseUrl) : trimSlashes(input.baseUrl),
    env_key: variable,
    api_backend: GROK_BACKENDS[input.protocol],
    ...(input.contextWindow ? { context_window: input.contextWindow } : {}),
    ...(Object.keys(headers).length > 0 ? { extra_headers: headers } : {}),
    // It sends a bearer key; the header a provider names is taken from the variable too.
    ...(hasKey && input.authKind === 'x-api-key'
      ? { env_http_headers: { 'x-api-key': variable } }
      : {}),
    ...(efforts.length > 0 && input.protocol !== 'anthropic'
      ? {
          reasoning_efforts: efforts.map((level) => ({
            id: level,
            value: level,
            label: level,
            default: level === startingEffort(efforts),
          })),
        }
      : {}),
  }
  const table = [
    `[model.${tomlKey(key)}]`,
    ...Object.entries(model).map(
      ([name, value]) => `${tomlKey(name)} = ${tomlValue(value as object)}`,
    ),
  ].join('\n')
  return {
    env: {
      GROK_HOME: `${PRIVATE_DIR_TOKEN}/${GROK_HOME_FOLDER}`,
      GROK_CONFIG: JSON.stringify({ models: { default: key, session_summary: key } }),
      [variable]: keyOf(input),
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      GROK_DISABLE_AUTOUPDATER: '1',
      GROK_FEEDBACK_ENABLED: '0',
      ...loopbackBypass(input),
    },
    mirrors: [
      {
        source: user.configDir ?? path.join(user.home, '.grok'),
        at: GROK_HOME_FOLDER,
        // A copy, since a first start writes into the file it finds, and a link would pass that on.
        overlay: { 'config.toml': (current) => `${(current ?? '').trimEnd()}\n\n${table}\n` },
        onlyIn: { '': GROK_LINKED },
      },
    ],
    acpModel: key,
  }
}

// ---------------------------------------------------------------------------------------------
// MiniMax Code: `custom_provider` in the `config.yaml` of its data folder, which names a model
// that has to be the default or the session is refused. The folder is a mirror that links only
// the user's sessions and their index, never the sign-in, which is bound to the folder's path. The
// copy of the config leaves out the user's own providers and its account key.

const MINIMAX_FOLDER = 'data'
const MINIMAX_PROVIDER = 'kettu'
const MINIMAX_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const MINIMAX_STRIPPED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'minimax_api',
  'custom_provider',
  'provider',
  'minimaxModelSource',
  'defaultModelVariant',
  'defaultModelThinking',
  'defaultModelContextWindow',
  'minimaxModelContextLimits',
])
const MINIMAX_APIS = {
  chat: 'openai-completions',
  responses: 'openai-responses',
  anthropic: 'anthropic-messages',
  gemini: 'google-generative-ai',
} as const

function minimax(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  const id = MINIMAX_PROVIDER
  const declaredIds = [...new Set([input.model, ...input.modelIds.map((m) => m.trim())])].filter(
    Boolean,
  )
  const models: Record<string, Record<string, unknown>> = {}
  for (const modelId of declaredIds) {
    const rawEfforts =
      input.modelEfforts?.[modelId] ?? (modelId === input.model ? input.efforts : undefined) ?? []
    const efforts = rawEfforts.filter((level) => MINIMAX_EFFORT_LEVELS.includes(level))
    const isTarget = modelId === input.model
    models[modelId] = {
      enabled: true,
      // Pin a single thinking mode per model so MiniMax Code 0.9.2+ never splits one model into
      // `#thinking` / `#none-thinking` variants that diverge from `custom_provider:kettu/<model>`.
      thinking_config: { mode: efforts.length > 0 ? 'forced_on' : 'forced_off' },
      ...(isTarget && (input.contextWindow || input.maxOutputTokens)
        ? {
            limit: {
              ...(input.contextWindow ? { context: input.contextWindow } : {}),
              ...(input.maxOutputTokens ? { output: input.maxOutputTokens } : {}),
            },
          }
        : {}),
      ...(efforts.length > 0
        ? {
            thinking: {
              effortOptions: efforts,
              defaultEffort: startingEffort(efforts) ?? efforts[0],
            },
          }
        : {}),
    }
  }
  const provider = {
    enabled: true,
    api: MINIMAX_APIS[input.protocol],
    options: {
      // The harness expands a variable that is the whole value, and only in the key.
      apiKey: `\${${KEY_VARIABLE}}`,
      baseURL: trimSlashes(input.baseUrl),
      ...(Object.keys(input.headers).length > 0 ? { headers: { ...input.headers } } : {}),
    },
    models,
  }
  const source = user.configDir ?? path.join(user.home, '.minimax')
  return {
    env: {
      MINIMAX_DATA_DIR: `${PRIVATE_DIR_TOKEN}/${MINIMAX_FOLDER}`,
      // Clear ambient MiniMax path/profile overrides so the mirrored data folder stays authoritative.
      MAVIS_DATA_DIR: '',
      MINIMAX_PROFILE: '',
      [KEY_VARIABLE]: keyOf(input),
      // Or it reaches its vendor for its catalog and its usage at every start.
      MCODE_OFFLINE: '1',
      ...loopbackBypass(input),
    },
    mirrors: [
      {
        source,
        at: MINIMAX_FOLDER,
        overlay: {
          'config.yaml': layered('yaml', (own) => {
            // The account's key, user providers, and stale official/variant overrides stay out.
            const rest = Object.fromEntries(
              Object.entries(own).filter(([name]) => !MINIMAX_STRIPPED_CONFIG_KEYS.has(name)),
            )
            return {
              ...rest,
              defaultModel: `custom_provider:${id}/${input.model}`,
              offline: true,
              dataContribution: { enabled: false },
              promptSuggestion: { enabled: false },
              custom_provider: { [id]: provider },
            }
          }),
        },
        // Its `v2` must be a folder of its own, and the sign-in is bound to the path of the folder.
        onlyIn: { '': ['plugins', 'v2'], v2: ['sessions', 'sqlite'] },
      },
    ],
    acpModel: `custom_provider:${id}/${input.model}`,
  }
}

// ---------------------------------------------------------------------------------------------
// Kimi Code: a provider and a model in the `config.toml` of a mirror of its folder, with the
// credentials and the managed provider they belong to left out, since signing out through the
// harness would delete them through a link. Its model variables outrank the config's default, so
// the user's are cleared. The key is read from a variable and the headers from another.

const KIMI_FOLDER = 'home'
const KIMI_PROVIDER = 'kettu'
const KIMI_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
const KIMI_DEFAULT_CONTEXT = 128_000
const KIMI_TYPES = {
  chat: 'openai',
  responses: 'openai_responses',
  anthropic: 'anthropic',
  gemini: 'google-genai',
} as const

function kimi(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  let baseUrl = trimSlashes(input.baseUrl)
  if (input.protocol === 'gemini') {
    // It adds its own version, and doubles one.
    baseUrl = splitGeminiEndpoint(input.baseUrl).base
  }
  const efforts = (input.efforts ?? []).filter((level) => KIMI_EFFORT_LEVELS.includes(level))
  const provider = {
    type: KIMI_TYPES[input.protocol],
    base_url: baseUrl,
    api_key_env: KEY_VARIABLE,
  }
  const model: Record<string, unknown> = {
    provider: KIMI_PROVIDER,
    model: input.model,
    max_context_size: input.contextWindow ?? KIMI_DEFAULT_CONTEXT,
    ...(efforts.length > 0
      ? {
          capabilities: ['thinking'],
          support_efforts: efforts,
          default_effort: startingEffort(efforts) ?? efforts[0],
        }
      : {}),
  }
  return {
    env: {
      KIMI_CODE_HOME: `${PRIVATE_DIR_TOKEN}/${KIMI_FOLDER}`,
      [KEY_VARIABLE]: keyOf(input),
      // Always set, so headers from the user's shell never go to this endpoint.
      KIMI_CODE_CUSTOM_HEADERS: Object.entries(input.headers)
        .map(([name, value]) => `${name}: ${value}`)
        .join('\n'),
      // A model of the user's own environment wins over the config's.
      KIMI_MODEL_NAME: '',
      KIMI_DISABLE_TELEMETRY: '1',
      KIMI_CODE_NO_AUTO_UPDATE: '1',
      ...loopbackBypass(input),
    },
    mirrors: [
      {
        source: user.configDir ?? path.join(user.home, '.kimi-code'),
        at: KIMI_FOLDER,
        overlay: {
          'config.toml': layered('toml', (own) => ({
            ...own,
            default_model: KIMI_KETTU_MODEL,
            telemetry: false,
            // The user's own providers, and the managed one the sign-in belongs to, are left out.
            providers: { [KIMI_PROVIDER]: provider },
            models: { [KIMI_KETTU_MODEL]: model },
          })),
        },
        onlyIn: {
          '': [
            'sessions',
            'database',
            'session_index.jsonl',
            'projects.json',
            'skills',
            'plugins',
            'AGENTS.md',
            'mcp.json',
            'bin',
            'user-history',
            'worktrees',
          ],
        },
      },
    ],
    acpModel: KIMI_KETTU_MODEL,
  }
}

/** The launch for a harness that takes a mirror of its own folder, or null for any other. */
export function buildHomeLaunch(input: AcpProviderLaunchInput): AcpProviderLaunch | null {
  switch (input.harnessId) {
    case 'copilot':
      return copilot(input)
    case 'grok':
      return grok(input)
    case 'minimax':
      return minimax(input)
    case 'kimi':
      return kimi(input)
    default:
      return null
  }
}
