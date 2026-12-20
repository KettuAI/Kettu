// The harnesses that keep their sign-in in their own folder and take a model provider only from a
// settings file there. The session gets a mirror of the user's folder in which that one file is
// replaced by a copy with the provider added, so the sign-in stays where the harness finds it and
// the user's file is never the one it writes.

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { splitGeminiEndpoint } from '@shared/providers'
import { parse } from 'jsonc-parser'
import { isMap, parseDocument } from 'yaml'
import type { AcpProviderLaunch, AcpProviderLaunchInput } from './acp-launch'
import {
  appendUrlPath,
  hasHeader,
  KEY_VARIABLE,
  keyOf,
  keyed,
  requireUser,
  trimSlashes,
  unsupported,
  withoutVersion,
} from './acp-launch-common'
import { PRIVATE_DIR_TOKEN } from './private-run'

/** The user's settings file as an object; anything that is not one reads as no settings. */
function settingsOf(text: string | null): Record<string, unknown> {
  if (text === null) return {}
  const value: unknown = parse(text)
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

// ---------------------------------------------------------------------------------------------
// Qoder and Qoder CN: `providers` in the user-level `settings.json`. A session over a provider the
// account may not use is refused by the harness, which would otherwise answer with its own model,
// so the launch names the model it needs and the session fails when it is not offered.

const QODER_HOME_FOLDER = 'home'

const QODER_EDITIONS = {
  qoder: { variable: 'QODER_CONFIG_DIR', folder: '.qoder' },
  'qoder-cn': { variable: 'QODERCN_CONFIG_DIR', folder: '.qoder-cn' },
} as const

const QODER_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

function qoder(
  input: AcpProviderLaunchInput,
  edition: (typeof QODER_EDITIONS)[keyof typeof QODER_EDITIONS],
): AcpProviderLaunch {
  const user = requireUser(input)
  const hasKey = keyed(input)
  let protocol: string
  let authType: string
  let baseUrl: string
  switch (input.protocol) {
    case 'chat':
      protocol = 'openai'
      authType = input.authKind === 'x-api-key' ? 'api-key' : 'bearer'
      baseUrl = trimSlashes(input.baseUrl)
      break
    case 'responses':
      protocol = 'openai-responses'
      authType = input.authKind === 'x-api-key' ? 'api-key' : 'bearer'
      baseUrl = trimSlashes(input.baseUrl)
      break
    case 'anthropic':
      protocol = 'anthropic'
      authType = input.authKind === 'x-api-key' ? 'api-key' : 'bearer'
      baseUrl = trimSlashes(input.baseUrl)
      break
    case 'gemini': {
      protocol = 'gemini'
      authType = 'google-api-key'
      const { base, version } = splitGeminiEndpoint(input.baseUrl)
      baseUrl = appendUrlPath(base, version)
      break
    }
  }
  // A name no repository's own settings can predict, so that none shadows this provider.
  const providerId = `kettu-${randomBytes(4).toString('hex')}`
  const efforts = (input.efforts ?? []).filter((level) => QODER_EFFORT_LEVELS.includes(level))
  const provider = {
    protocol,
    authType,
    baseUrl,
    // The harness expands the variable; a provider without a key sends no authorization.
    apiKey: hasKey ? `\${${KEY_VARIABLE}}` : '',
    model: input.model,
    displayName: input.model,
    models: [
      {
        model: input.model,
        displayName: input.model,
        ...(input.contextWindow ? { contextWindow: input.contextWindow } : {}),
        ...(input.maxOutputTokens ? { maxOutputTokens: input.maxOutputTokens } : {}),
        capabilities: {
          tools: true,
          vision: true,
          ...(efforts.length > 0
            ? {
                thinking: {
                  modes: ['enabled'],
                  supportsEffort: true,
                  supportedEffortLevels: efforts,
                },
              }
            : {}),
        },
      },
    ],
  }
  const modelName = `${providerId}/${input.model}`
  return {
    env: {
      [edition.variable]: `${PRIVATE_DIR_TOKEN}/${QODER_HOME_FOLDER}`,
      ...(hasKey ? { [KEY_VARIABLE]: keyOf(input) } : {}),
    },
    mirrors: [
      {
        source: user.configDir ?? path.join(user.home, edition.folder),
        at: QODER_HOME_FOLDER,
        overlay: {
          // Replacing the file drops the user's own providers from the session; the rest of what
          // it holds stays.
          'settings.json': (current) => {
            const own = settingsOf(current)
            const chosen =
              typeof own.model === 'object' && own.model !== null && !Array.isArray(own.model)
                ? (own.model as Record<string, unknown>)
                : {}
            return `${JSON.stringify(
              {
                ...own,
                providers: { [providerId]: provider },
                model: { ...chosen, name: modelName },
              },
              null,
              2,
            )}\n`
          },
        },
        // What the harness logs and caches in the folder names the mirror, and is of no use to the
        // user's own runs.
        keepOut: ['logs', 'umid-cache.json', 'host-actions', 'tmp'],
      },
    ],
    acpModel: modelName,
  }
}

// ---------------------------------------------------------------------------------------------
// crow-cli: one `config.yaml` in a folder it is told to read. A copy of the user's file with its
// providers and models replaced keeps their tools, prompts and database path.

const CROW_HOME_FOLDER = 'home'
const CROW_PROVIDER = 'kettu'
const CROW_MODEL = 'kettu-model'

/** The user's `config.yaml` with the one provider and its model; the rest of the file stays. */
function crowConfig(current: string | null, input: AcpProviderLaunchInput): string {
  const parsed = current === null ? null : parseDocument(current)
  const doc =
    parsed && parsed.errors.length === 0 && isMap(parsed.contents) ? parsed : parseDocument('{}')
  doc.set(
    'providers',
    doc.createNode({
      [CROW_PROVIDER]: {
        base_url: trimSlashes(input.baseUrl),
        // The harness expands the reference from its environment.
        api_key: keyed(input) ? `\${${KEY_VARIABLE}}` : '',
      },
    }),
  )
  doc.set(
    'models',
    doc.createNode({ [CROW_MODEL]: { provider: CROW_PROVIDER, model: input.model } }),
  )
  return String(doc)
}

function crowCli(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  if (input.protocol !== 'chat') return unsupported(input)
  return {
    env: keyed(input) ? { [KEY_VARIABLE]: keyOf(input) } : {},
    args: ['--config-dir', `${PRIVATE_DIR_TOKEN}/${CROW_HOME_FOLDER}`],
    mirrors: [
      {
        source: user.configDir ?? path.join(user.home, '.agents', 'crow'),
        at: CROW_HOME_FOLDER,
        overlay: { 'config.yaml': (current) => crowConfig(current, input) },
      },
    ],
    // Its model is `provider:model`; the first split is at the colon.
    acpModel: `${CROW_PROVIDER}:${input.model}`,
  }
}

// ---------------------------------------------------------------------------------------------
// DimCode: its providers are read from `providers.json` once, when it makes its database, so the
// database is the run's own and the rest of its folder is the user's. The file holds the key, as
// the harness has no other way to take it, and goes with the run.

const DIMCODE_PROVIDER = 'kettu'
const DIMCODE_DATA_FOLDER = 'v2'
const DIMCODE_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
/** Its one database, with the providers, credentials and sessions of the user. */
const DIMCODE_DATABASE = ['dimcode.sqlite', 'dimcode.sqlite-shm', 'dimcode.sqlite-wal']

function dimcode(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  let adapter: string
  let baseUrl = trimSlashes(input.baseUrl)
  switch (input.protocol) {
    case 'chat':
      adapter = 'openai-compatible'
      break
    case 'responses':
      adapter = 'openai-responses'
      break
    case 'anthropic':
      adapter = 'anthropic'
      break
    case 'gemini': {
      adapter = 'gemini'
      // A model id with a slash is read as a resource name, and the harness adds its own version.
      const { base, version } = splitGeminiEndpoint(input.baseUrl)
      if (input.model.includes('/') || version.toLowerCase() !== 'v1beta') return unsupported(input)
      baseUrl = appendUrlPath(base, version)
      break
    }
  }
  const efforts = (input.efforts ?? []).filter((level) => DIMCODE_EFFORT_LEVELS.includes(level))
  const output =
    input.maxOutputTokens ??
    (input.contextWindow ? Math.min(32_000, input.contextWindow >> 1) : null)
  const model = {
    id: input.model,
    name: input.model,
    ...(input.contextWindow && output ? { limit: { context: input.contextWindow, output } } : {}),
    ...(efforts.length > 0 ? { reasoning: { supported: true, effortOptions: efforts } } : {}),
  }
  const provider: Record<string, unknown> = {
    providerId: DIMCODE_PROVIDER,
    enabled: true,
    baseUrl,
    // The OpenAI adapters send a bearer key; another scheme is a header the credential names.
    ...(keyed(input) &&
    input.authKind === 'x-api-key' &&
    ['chat', 'responses'].includes(input.protocol)
      ? { credential: { type: 'custom', customHeaders: { 'x-api-key': keyOf(input) } } }
      : { apiKey: keyOf(input) }),
    ...(Object.keys(input.headers).length > 0 ? { headers: { ...input.headers } } : {}),
    metadata: { name: 'Kettu', adapter, activeModelId: input.model, models: [model] },
  }
  const root = user.configDir ?? path.join(user.home, '.dimcode', 'v2')
  return {
    env: {
      // A folder named `v2` is the data folder itself.
      DIMCODE_HOME: `${PRIVATE_DIR_TOKEN}/${DIMCODE_DATA_FOLDER}`,
      DIMCODE_DISABLE_AUTOUPDATE: '1',
    },
    mirrors: [
      {
        source: path.basename(root) === 'v2' ? root : path.join(root, 'v2'),
        at: DIMCODE_DATA_FOLDER,
        overlay: {
          'providers.json': `${JSON.stringify({ providers: [provider], updatedAt: new Date().toISOString() }, null, 2)}\n`,
        },
        // With the user's database linked, the session would run on the user's own provider.
        keepOut: DIMCODE_DATABASE,
      },
    ],
    acpModel: `${DIMCODE_PROVIDER}/${input.model}`,
  }
}

// ---------------------------------------------------------------------------------------------
// Kimchi: `models.json` of its agent folder, which the session gets a mirror of. The harness
// takes its start model from a variable and carries on with the user's own model when it cannot
// honour it, and deletes a sign-in whose provider its models file does not list, so the launch
// names the model it needs and keeps the user's Kimchi providers in the file.

const KIMCHI_HOME_FOLDER = 'agent'
const KIMCHI_PROVIDER = 'kettu'
const KIMCHI_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const

/** The user's models file reduced to the providers of Kimchi's own, whose sign-ins hang on them. */
function kimchiOwnProviders(current: string | null): Record<string, unknown> {
  const providers = settingsOf(current).providers
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return {}
  return Object.fromEntries(
    Object.entries(providers as Record<string, unknown>).filter(([name]) =>
      name.startsWith('kimchi-'),
    ),
  )
}

function kimchi(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  const hasKey = keyed(input)
  let api: string
  let baseUrl = trimSlashes(input.baseUrl)
  switch (input.protocol) {
    case 'chat':
      api = 'openai-completions'
      break
    case 'responses':
      api = 'openai-responses'
      break
    case 'anthropic':
      api = 'anthropic-messages'
      // It adds `/v1/messages` to the base.
      baseUrl = withoutVersion(input.baseUrl)
      break
    case 'gemini': {
      api = 'google-generative-ai'
      const { base, version } = splitGeminiEndpoint(input.baseUrl)
      baseUrl = appendUrlPath(base, version)
      break
    }
  }
  const reference = `$${KEY_VARIABLE}`
  const headers: Record<string, string> = { ...input.headers }
  // The harness sends a bearer key on the OpenAI protocols and its own header on Anthropic's, and
  // another scheme is added to that one. Gemini's key is always its own header.
  const openAi = input.protocol === 'chat' || input.protocol === 'responses'
  if (hasKey && input.authKind === 'x-api-key' && openAi && !hasHeader(headers, 'x-api-key')) {
    headers['x-api-key'] = reference
  }
  const efforts = (input.efforts ?? []).filter((level) =>
    (KIMCHI_LEVELS as readonly string[]).includes(level),
  )
  const model: Record<string, unknown> = {
    id: input.model,
    name: input.model,
    reasoning: efforts.length > 0,
    input: ['text', 'image'],
    ...(input.contextWindow ? { contextWindow: input.contextWindow } : {}),
    ...(input.maxOutputTokens ? { maxTokens: input.maxOutputTokens } : {}),
    ...(efforts.length > 0
      ? {
          // The levels left out are hidden from the picker.
          thinkingLevelMap: Object.fromEntries(
            KIMCHI_LEVELS.filter((level) => !efforts.includes(level)).map((level) => [level, null]),
          ),
        }
      : {}),
  }
  const provider: Record<string, unknown> = {
    name: 'Kettu',
    baseUrl,
    api,
    // The harness expands the variable; a provider's models are hidden when it comes out empty.
    apiKey: reference,
    ...(hasKey && input.authKind === 'bearer' && input.protocol === 'anthropic'
      ? { authHeader: true }
      : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    models: [model],
  }
  const moved = user.env.KIMCHI_CODING_AGENT_DIR?.trim()
  const source = moved
    ? moved.startsWith('~')
      ? path.join(user.home, moved.slice(1))
      : moved
    : path.join(user.home, '.config', 'kimchi', 'harness')
  const modelName = `${KIMCHI_PROVIDER}/${input.model}`
  return {
    env: {
      KIMCHI_CODING_AGENT_DIR: `${PRIVATE_DIR_TOKEN}/${KIMCHI_HOME_FOLDER}`,
      KIMCHI_START_MODEL: modelName,
      [KEY_VARIABLE]: keyOf(input),
      // What it would send to its own servers with the user's account.
      KIMCHI_NO_UPDATE_CHECK: '1',
      KIMCHI_TELEMETRY_ENABLED: '0',
      KIMCHI_PERF_TELEMETRY: '0',
      KIMCHI_MEMORY_CAPTURE: 'off',
      KIMCHI_PR_COST_REPORTING: '0',
      KIMCHI_REMOTE_RUN: '0',
    },
    mirrors: [
      {
        source,
        at: KIMCHI_HOME_FOLDER,
        overlay: {
          'models.json': (current) =>
            `${JSON.stringify({ providers: { ...kimchiOwnProviders(current), [KIMCHI_PROVIDER]: provider } }, null, 2)}\n`,
          // It rewrites these two at every start, and a model change writes its choice to the
          // settings, so the session gets copies of its own.
          'settings.json': (current) => current ?? '{}\n',
          'auth.json': (current) => current ?? '{}\n',
        },
      },
    ],
    acpModel: modelName,
  }
}

export function buildMirroredLaunch(input: AcpProviderLaunchInput): AcpProviderLaunch | null {
  switch (input.harnessId) {
    case 'qoder':
      return qoder(input, QODER_EDITIONS.qoder)
    case 'qoder-cn':
      return qoder(input, QODER_EDITIONS['qoder-cn'])
    case 'kimchi':
      return kimchi(input)
    case 'crow-cli':
      return crowCli(input)
    case 'dimcode':
      return dimcode(input)
    default:
      return null
  }
}
