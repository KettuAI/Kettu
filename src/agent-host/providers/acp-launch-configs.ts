// The plain ACP harnesses that take a model provider through a config of Kettu's own: a profile
// file in a folder of the run, a JSON value in the environment, or a mirror of the user's folder
// with the files this launch replaces. The key stays in the environment, named by a reference the
// harness expands, wherever the harness reads one; a file the run writes holds the key only when
// the harness has no other way to take it.

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { splitGeminiEndpoint } from '@shared/providers'
import type { AcpProviderLaunch, AcpProviderLaunchInput, ProviderUserContext } from './acp-launch'
import { PRIVATE_DIR_TOKEN } from './private-run'

/** Sent as the key when a provider needs none, for a harness that wants one set. */
export const KEYLESS = 'local-no-key'

/** The variable that carries the key of a provider session to a harness that expands references. */
export const KEY_VARIABLE = 'KETTU_PROVIDER_KEY'

export function unsupported(input: AcpProviderLaunchInput): never {
  throw new Error(`${input.harnessId} cannot use a ${input.protocol} endpoint directly`)
}

function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  const wanted = name.toLowerCase()
  return Object.keys(headers).some((header) => header.toLowerCase() === wanted)
}

function trimSlashes(url: string): string {
  return url.replace(/\/+$/, '')
}

/** An Anthropic endpoint's base with its `/v1`, which Kettu's own endpoints may leave out. */
function withVersion(url: string): string {
  const base = trimSlashes(url)
  return /\/v1$/i.test(base) ? base : `${base}/v1`
}

function withoutVersion(url: string): string {
  return trimSlashes(url).replace(/\/v1$/i, '')
}

/** What a harness takes as the key of a provider that needs none. */
function keyOf(input: AcpProviderLaunchInput): string {
  return input.token ?? KEYLESS
}

/** Whether the endpoint takes a key, and so a request header or variable has to carry it. */
function keyed(input: AcpProviderLaunchInput): boolean {
  return input.token !== null && input.authKind !== 'none'
}

/** The effort a model starts on, the way the model menu picks it. */
function startingEffort(levels: readonly string[]): string | null {
  const tunable = levels.filter((level) => !['', 'none', 'off', 'default'].includes(level))
  if (tunable.length === 0) return null
  return tunable.includes('medium') ? 'medium' : tunable[0]!
}

function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}

/**
 * The variables that keep a Python HTTP client off the system proxy for a local endpoint, which
 * macOS hands it even for the loopback address; the bypass list the user set stays in it.
 */
function loopbackBypass(input: AcpProviderLaunchInput): Record<string, string> {
  if (!isLoopback(input.baseUrl)) return {}
  const env = input.user?.env ?? {}
  const own = (env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const list = [...new Set([...own, '127.0.0.1', 'localhost', '::1'])].join(',')
  return { NO_PROXY: list, no_proxy: list }
}

function requireUser(input: AcpProviderLaunchInput): ProviderUserContext {
  if (!input.user) throw new Error(`${input.harnessId} needs the user's own folder to start`)
  return input.user
}

// ---------------------------------------------------------------------------------------------
// Junie: a profile file in a folder of the run, picked by name.

const JUNIE_PROFILE = 'kettu'
const JUNIE_PROFILE_FILE = `models/${JUNIE_PROFILE}.json`

function junie(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const hasKey = keyed(input)
  // Junie expands `${NAME}` in its key and in header values, so the file never holds the key.
  const reference = `\${${KEY_VARIABLE}}`
  const headers: Record<string, string> = { ...input.headers }
  let apiType: string
  let baseUrl: string
  // The harness sends its key as `Authorization: Bearer` on every protocol; another scheme goes in
  // a header of its own.
  let scheme: 'bearer' | 'x-api-key' | 'x-goog-api-key'
  switch (input.protocol) {
    case 'chat':
      apiType = 'OpenAICompletion'
      baseUrl = `${trimSlashes(input.baseUrl)}/chat/completions`
      scheme = input.authKind === 'x-api-key' ? 'x-api-key' : 'bearer'
      break
    case 'responses':
      apiType = 'OpenAIResponses'
      baseUrl = `${trimSlashes(input.baseUrl)}/responses`
      scheme = input.authKind === 'x-api-key' ? 'x-api-key' : 'bearer'
      break
    case 'anthropic':
      apiType = 'Anthropic'
      baseUrl = `${withVersion(input.baseUrl)}/messages`
      scheme = input.authKind === 'x-api-key' ? 'x-api-key' : 'bearer'
      break
    case 'gemini': {
      apiType = 'Google'
      // The model is only in the address; the profile's own id is not put into it.
      const { base, version } = splitGeminiEndpoint(input.baseUrl)
      const model = input.model.replace(/^models\//, '')
      baseUrl = `${base}/${version}/models/${model}:generateContent`
      scheme = 'x-goog-api-key'
      break
    }
  }
  const profile: Record<string, unknown> = {
    id: input.model,
    displayName: input.model,
    baseUrl,
    apiType,
  }
  if (hasKey) {
    if (scheme === 'bearer') profile.apiKey = reference
    else if (!hasHeader(headers, scheme)) headers[scheme] = reference
  }
  if (Object.keys(headers).length > 0) profile.extraHeaders = headers
  if (input.efforts && input.efforts.length > 0) {
    profile.efforts = [...input.efforts]
    const starting = startingEffort(input.efforts)
    if (starting) profile.defaultEffort = starting
  }
  return {
    env: {
      JUNIE_MODEL_LOCATIONS: `${PRIVATE_DIR_TOKEN}/models`,
      JUNIE_MODEL: `custom:${JUNIE_PROFILE}`,
      // A profile of the same name in the project, or the user's own, would otherwise win.
      JUNIE_MODEL_DEFAULT_LOCATIONS: 'false',
      ...(hasKey ? { [KEY_VARIABLE]: input.token! } : {}),
    },
    files: { [JUNIE_PROFILE_FILE]: `${JSON.stringify(profile, null, 2)}\n` },
  }
}

// ---------------------------------------------------------------------------------------------
// Mistral Vibe: its settings layer in the environment, over a mirror of its folder whose
// `config.toml` takes the writes an ACP model or thinking change makes.

const VIBE_PROVIDER = 'kettu-session'
const VIBE_MODEL_ALIAS = 'kettu-session'
const VIBE_HOME_FOLDER = 'home'

function mistralVibe(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  let apiStyle: string
  let apiBase: string
  switch (input.protocol) {
    case 'chat':
      apiStyle = 'openai'
      apiBase = trimSlashes(input.baseUrl)
      break
    case 'responses':
      apiStyle = 'openai-responses'
      apiBase = trimSlashes(input.baseUrl)
      break
    case 'anthropic':
      apiStyle = 'anthropic'
      // It adds `/v1/messages` to the base.
      apiBase = withoutVersion(input.baseUrl)
      break
    default:
      return unsupported(input)
  }
  const provider: Record<string, unknown> = {
    name: VIBE_PROVIDER,
    api_base: apiBase,
    api_key_env_var: KEY_VARIABLE,
    api_style: apiStyle,
    backend: 'generic',
  }
  if (Object.keys(input.headers).length > 0) provider.extra_headers = { ...input.headers }
  if (input.protocol !== 'anthropic' && keyed(input) && input.authKind === 'x-api-key') {
    // The OpenAI adapters send a bearer key, so this one goes in a header the variable fills.
    provider.api_key_env_var = ''
    provider.env_http_headers = { 'x-api-key': KEY_VARIABLE }
  }
  const model: Record<string, unknown> = {
    name: input.model,
    provider: VIBE_PROVIDER,
    alias: VIBE_MODEL_ALIAS,
  }
  if (input.contextWindow) model.max_context_length = input.contextWindow
  if (input.efforts && input.efforts.length > 0) {
    model.thinking_levels = [...input.efforts]
    const starting = startingEffort(input.efforts)
    if (starting) model.thinking = starting
  }
  return {
    env: {
      VIBE_HOME: `${PRIVATE_DIR_TOKEN}/${VIBE_HOME_FOLDER}`,
      VIBE_PROVIDERS: JSON.stringify([provider]),
      VIBE_MODELS: JSON.stringify([model]),
      VIBE_ACTIVE_MODEL: VIBE_MODEL_ALIAS,
      VIBE_ENABLE_BUILTIN_MODELS: 'false',
      VIBE_ENABLE_TELEMETRY: 'false',
      // Never reach the user's Keychain when the variable of the key is missing.
      VIBE_TEST_DISABLE_KEYRING: '1',
      [KEY_VARIABLE]: keyOf(input),
      ...loopbackBypass(input),
    },
    mirrors: [
      {
        source: user.configDir ?? path.join(user.home, '.vibe'),
        at: VIBE_HOME_FOLDER,
        // Changing the model or the thinking level over ACP rewrites `config.toml`, so the session
        // gets a copy of its own and the user's file is left as it was.
        overlay: { 'config.toml': (current) => current ?? '' },
      },
    ],
  }
}

// ---------------------------------------------------------------------------------------------
// CodeBuddy: the `models.json` of a mirror of its folder, with the cache that would hold the
// resolved key and the counters and logs it keeps kept out of the user's.

const CODEBUDDY_HOME_FOLDER = 'home'

/** A name no repository's own `models.json` can know, for the variable that carries the key. */
function secretVariable(): string {
  return `KETTU_KEY_${randomBytes(6).toString('hex').toUpperCase()}`
}

function codebuddy(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  if (input.protocol !== 'chat' && input.protocol !== 'responses') return unsupported(input)
  // A project's own `models.json` outranks the user's for a model of the same name, and expands
  // any variable in its key, so the one that holds this key has a name it cannot guess.
  const variable = secretVariable()
  const efforts = input.efforts ?? []
  const model: Record<string, unknown> = {
    id: input.model,
    name: input.model,
    vendor: 'OpenAI',
    ...(input.protocol === 'responses' ? { api: 'openai-responses' } : {}),
    url: trimSlashes(input.baseUrl),
    // Without a key of its own the model would be sent the one that lets the session open.
    apiKey: `\${${variable}}`,
    supportsToolCall: true,
    supportsImages: true,
    supportsReasoning: efforts.length > 0,
  }
  if (input.contextWindow) model.maxInputTokens = input.contextWindow
  if (input.maxOutputTokens) model.maxOutputTokens = input.maxOutputTokens
  const home = `${PRIVATE_DIR_TOKEN}/${CODEBUDDY_HOME_FOLDER}`
  return {
    env: {
      CODEBUDDY_CONFIG_DIR: home,
      // Its models file, when the user's environment moves it somewhere else.
      ...(user.env.WORKBUDDY_CONFIG_DIR ? { WORKBUDDY_CONFIG_DIR: home } : {}),
      // Any text opens the session without a sign-in; it is not sent anywhere.
      CODEBUDDY_API_KEY: 'kettu-provider-session',
      [variable]: keyOf(input),
      // Always set, so headers from the user's shell never go to this endpoint.
      CODEBUDDY_CUSTOM_HEADERS: Object.entries(input.headers)
        .map(([name, value]) => `${name}: ${value}`)
        .join('\n'),
      CODEBUDDY_MODEL: input.model,
      CODEBUDDY_CREDENTIALS_IN_MEMORY: '1',
      // What it would save in the user's folder instead of the model: a cache of the key it
      // resolved, counters and logs that name this folder.
      CODEBUDDY_DISABLE_LOCAL_STORAGE: '1',
      CODEBUDDY_DISABLE_USER_STATE: '1',
      CODEBUDDY_DISABLE_FILE_LOGS: '1',
      DISABLE_TELEMETRY: '1',
      CODEBUDDY_SKIP_BUILTIN_MARKETPLACE: '1',
    },
    mirrors: [
      {
        source: user.configDir ?? path.join(user.home, '.codebuddy'),
        at: CODEBUDDY_HOME_FOLDER,
        // The user's own models are left out of a session on a provider.
        overlay: {
          'models.json': `${JSON.stringify({ models: [model], availableModels: [input.model] }, null, 2)}\n`,
        },
        keepOut: ['local_storage'],
      },
    ],
  }
}

// ---------------------------------------------------------------------------------------------
// Minion Code: the `config/config.yaml` of a root folder of the run. A sign-in to OpenRouter in
// its own folder outranks any model, so a session over one is refused.

const MINION_MODEL = 'kettu'
const MINION_CONFIG = 'config/config.yaml'

/** Where Python finds the home folder, which holds the sign-in. */
function pythonHome(user: ProviderUserContext): string {
  return (user.platform === 'win32' ? user.env.USERPROFILE : user.env.HOME) || user.home
}

function minion(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  if (input.protocol !== 'chat') return unsupported(input)
  const lines = [
    'models:',
    `  ${MINION_MODEL}:`,
    '    api_type: openai',
    `    base_url: ${JSON.stringify(trimSlashes(input.baseUrl))}`,
    // Taken from the variable when the whole value names one.
    `    api_key: ${JSON.stringify(`\${${KEY_VARIABLE}}`)}`,
    `    model: ${JSON.stringify(input.model)}`,
  ]
  if (input.maxOutputTokens) lines.push(`    max_tokens: ${input.maxOutputTokens}`)
  return {
    env: {
      MINION_ROOT: PRIVATE_DIR_TOKEN,
      [KEY_VARIABLE]: keyOf(input),
      // Opens the session without its sign-in; the configured key is the one used.
      OPENAI_API_KEY: KEYLESS,
      ...loopbackBypass(input),
    },
    args: ['--model', MINION_MODEL],
    files: { [MINION_CONFIG]: `${lines.join('\n')}\n` },
    checks: [
      {
        file: path.join(pythonHome(user), '.minion', 'credentials.json'),
        refuse: (text) => {
          let token: unknown
          try {
            token = (JSON.parse(text ?? '') as { access_token?: unknown } | null)?.access_token
          } catch {
            return null
          }
          return typeof token === 'string' && token !== ''
            ? 'Minion Code is signed in to OpenRouter, and that sign-in takes every session to OpenRouter whatever model API is chosen. Sign out of Minion Code to use a model API with it.'
            : null
        },
      },
    ],
  }
}

// ---------------------------------------------------------------------------------------------
// VT Code: one of its built-in providers, chosen by flag, with the endpoint and key it reads for
// that provider from the environment. It sends no header of the provider's own.

/** An id with no `/` or `:`. */
const VTCODE_PLAIN_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** An id of a vendor and a model, with a tag, which only OpenRouter's provider keeps as it is. */
const VTCODE_VENDOR_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/

/** The providers whose base URL and key it reads from the environment, in the OpenAI style. */
const VTCODE_OPENAI_STYLE = [
  'OPENAI',
  'OPENRESPONSES',
  'OPENROUTER',
  'DEEPSEEK',
  'MOONSHOT',
  'ZAI',
  'MINIMAX',
  'HUGGINGFACE',
] as const

function vtcode(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const plain = VTCODE_PLAIN_MODEL.test(input.model)
  const vendored = VTCODE_VENDOR_MODEL.test(input.model)
  let provider: string
  switch (input.protocol) {
    case 'chat':
      if (!plain && !vendored) return unsupported(input)
      provider = plain ? 'openai' : 'openrouter'
      break
    case 'responses':
      if (!plain) return unsupported(input)
      provider = 'openresponses'
      break
    case 'anthropic':
      if (!plain) return unsupported(input)
      provider = 'anthropic'
      break
    case 'gemini':
      if (!plain) return unsupported(input)
      provider = 'gemini'
      break
  }
  const key = keyOf(input)
  const base = trimSlashes(input.baseUrl)
  const { base: host, version } = splitGeminiEndpoint(input.baseUrl)
  // It reads a model id for the vendor it belongs to and sends one that looks like another's there
  // whatever provider was chosen, so a prompt would leave for a host the user did not pick, with
  // the key of the user's own for it. Every provider is pointed at this endpoint and given this key
  // instead, the one chosen by what it speaks and the others only to keep what they send here.
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: withVersion(input.baseUrl),
    ANTHROPIC_API_KEY: key,
    GEMINI_BASE_URL: `${host}/${version}`,
    GEMINI_API_KEY: key,
    GOOGLE_API_KEY: key,
    Z_AI_API_KEY: key,
    HF_TOKEN: key,
  }
  for (const name of VTCODE_OPENAI_STYLE) {
    env[`${name}_BASE_URL`] = base
    env[`${name}_API_KEY`] = key
  }
  return {
    env,
    // Flags beat a folder's own settings, and the environment does not.
    argsBefore: ['--provider', provider, '--model', input.model],
  }
}

/** The launch for a plain ACP harness that takes a private config, or null for any other. */
export function buildConfigLaunch(input: AcpProviderLaunchInput): AcpProviderLaunch | null {
  switch (input.harnessId) {
    case 'junie':
      return junie(input)
    case 'mistral-vibe':
      return mistralVibe(input)
    case 'codebuddy':
      return codebuddy(input)
    case 'minion':
      return minion(input)
    case 'vtcode':
      return vtcode(input)
    default:
      return null
  }
}
