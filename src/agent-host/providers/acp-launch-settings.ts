// The harnesses that take a model provider from a settings file of Kettu's own for the process: a
// copy of the user's system settings with the provider added for Qwen Code, a file of custom models
// for Factory Droid, a config file for Stakpak. The key stays in the environment under a name no
// folder's own files can know, or is a reference the harness expands, wherever the harness reads
// one; a file holds it only when the harness has no other way to take it.

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { stringify as stringifyToml } from '@decimalturn/toml-patch'
import { protocolsForModel } from '@shared/agent-providers'
import { splitGeminiEndpoint } from '@shared/providers'
import type { AcpProviderLaunch, AcpProviderLaunchInput } from './acp-launch'
import {
  KEY_VARIABLE,
  keyed,
  keyOf,
  loopbackBypass,
  requireUser,
  secretVariable,
  startingEffort,
  trimSlashes,
  unsupported,
  withVersion,
  withoutVersion,
} from './acp-launch-common'
import { qwenSystemSettingsPath } from '../folder-holds'
import { layered, mergeDeep } from './config-merge'
import { PRIVATE_DIR_TOKEN } from './private-run'

// ---------------------------------------------------------------------------------------------
// Qwen Code: `modelProviders` of its system settings, which outrank the user's and a folder's. The
// session gets a copy of the user's system settings, if there are any, with the provider added and
// its folder trust turned on over an empty trust list, so that no folder's `.env` or settings are
// read. A key under a name of its own is used since any `.env` it reads would replace one it shares.

const QWEN_SYSTEM_FOLDER = 'system'
const QWEN_TRUSTED_FOLDERS = 'trusted-folders.json'
const QWEN_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

const QWEN_DEFAULT_OUTPUT = 32000
const QWEN_MAX_THINKING = 16000
const QWEN_MIN_THINKING = 1024

/** How it names the models of each wire: the suffix its ACP model ids carry. */
const QWEN_WIRES = {
  chat: { type: 'openai', suffix: 'openai' },
  responses: { type: 'openai', suffix: 'openai-responses' },
  anthropic: { type: 'anthropic', suffix: 'anthropic' },
  gemini: { type: 'gemini', suffix: 'gemini' },
} as const

function qwen(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  const wire = QWEN_WIRES[input.protocol]
  const variable = secretVariable()
  let baseUrl = trimSlashes(input.baseUrl)
  switch (input.protocol) {
    case 'anthropic':
      // The SDK adds `/v1/messages` to it.
      baseUrl = withoutVersion(input.baseUrl)
      break
    case 'gemini': {
      // The harness joins its version and the model's address to the host.
      const { base, version } = splitGeminiEndpoint(input.baseUrl)
      if (version.toLowerCase() !== 'v1beta') return unsupported(input)
      baseUrl = base
      break
    }
  }
  const headers: Record<string, string> = { ...input.headers }
  // It sends the key as a bearer token on the OpenAI and Anthropic wires, and the header a
  // provider takes it in is added to that one; `${NAME}` is expanded from the environment.
  if (
    input.token !== null &&
    input.authKind === 'x-api-key' &&
    (input.protocol === 'chat' || input.protocol === 'responses' || input.protocol === 'anthropic')
  ) {
    const own = Object.keys(headers).find((name) => name.toLowerCase() === 'x-api-key')
    if (!own) headers['x-api-key'] = `\${${variable}}`
  }
  const efforts = (input.efforts ?? []).filter((level) => QWEN_EFFORT_LEVELS.includes(level))
  // Left to itself it asks every model for 32000 tokens, and an Anthropic one for extended
  // thinking with a budget that is not below that.
  const output = input.maxOutputTokens ?? QWEN_DEFAULT_OUTPUT
  const budget = Math.min(QWEN_MAX_THINKING, Math.floor(output / 2))
  const generation: Record<string, unknown> = {
    ...(Object.keys(headers).length > 0 ? { customHeaders: headers } : {}),
    ...(input.maxOutputTokens ? { samplingParams: { max_tokens: input.maxOutputTokens } } : {}),
    ...(input.contextWindow ? { contextWindowSize: input.contextWindow } : {}),
    ...(input.protocol === 'anthropic'
      ? {
          reasoning:
            efforts.length > 0 && budget >= QWEN_MIN_THINKING ? { budget_tokens: budget } : false,
        }
      : {}),
  }
  const model: Record<string, unknown> = {
    id: input.model,
    name: input.model,
    baseUrl,
    envKey: variable,
    ...(input.protocol === 'responses' ? { wireApi: 'responses' } : {}),
    ...(Object.keys(generation).length > 0 ? { generationConfig: generation } : {}),
  }
  const system = qwenSystemSettingsPath(user.env, user.platform)
  const folder = `${PRIVATE_DIR_TOKEN}/${QWEN_SYSTEM_FOLDER}`
  return {
    env: {
      QWEN_CODE_SYSTEM_SETTINGS_PATH: `${folder}/${path.basename(system)}`,
      QWEN_CODE_TRUSTED_FOLDERS_PATH: `${PRIVATE_DIR_TOKEN}/${QWEN_TRUSTED_FOLDERS}`,
      // It reads a key from the environment, and a provider without one still needs a value.
      [variable]: keyOf(input),
      ...loopbackBypass(input),
    },
    files: { [QWEN_TRUSTED_FOLDERS]: '{}\n' },
    mirrors: [
      {
        source: path.dirname(system),
        at: QWEN_SYSTEM_FOLDER,
        overlay: {
          [path.basename(system)]: layered('json', (own) => ({
            ...mergeDeep(own, {
              // Over an empty list, so that no folder's `.env` or settings are read.
              security: { folderTrust: { enabled: true }, auth: { selectedType: wire.type } },
              model: { name: input.model },
              // What it would send to its vendor and write into the user's folder otherwise.
              privacy: { usageStatisticsEnabled: false },
              general: { enableAutoUpdate: false },
              memory: { enableManagedAutoMemory: false },
            }),
            // Only the provider chosen: an empty list replaces the user's own models of a wire.
            modelProviders: { openai: [], anthropic: [], gemini: [], [wire.type]: [model] },
          })),
        },
      },
    ],
    // The model list names each model with the wire it speaks.
    acpModel: `${input.model}(${wire.suffix})`,
  }
}

// ---------------------------------------------------------------------------------------------
// Stakpak: a profile of a config file given by path, which names one model and the endpoint of
// the provider that model's name selects. It reads the key from the variable of that provider, so
// the file holds none, and takes the user's `STAKPAK_*` variables over the profile, so they are
// cleared. It sends neither headers of a provider's own nor any other scheme than its provider's.

const STAKPAK_PROFILE = 'kettu'
const STAKPAK_CONFIG = 'config.toml'
/** Where its own service's calls go, which is nowhere. */
const STAKPAK_NO_SERVICE = 'http://127.0.0.1:9'

const STAKPAK_PROVIDERS = {
  anthropic: { section: 'anthropic', variable: 'ANTHROPIC_API_KEY' },
  chat: { section: 'openai', variable: 'OPENAI_API_KEY' },
} as const

function stakpak(input: AcpProviderLaunchInput): AcpProviderLaunch {
  // It sends a model to the provider its name selects, whatever the profile says.
  if (input.protocol !== 'anthropic' && input.protocol !== 'chat') return unsupported(input)
  if (!protocolsForModel('stakpak', input.model).includes(input.protocol)) {
    throw new Error(`stakpak would send the model ${input.model} to a provider other than this one`)
  }
  const provider = STAKPAK_PROVIDERS[input.protocol]
  const config = {
    settings: {
      collect_telemetry: false,
      // Or it adds its session files to the project's `.gitignore`.
      auto_append_gitignore: false,
    },
    profiles: {
      [STAKPAK_PROFILE]: {
        provider: 'local',
        model: input.model,
        api_endpoint: STAKPAK_NO_SERVICE,
        providers: {
          // The section's name is the one its variable's provider is registered under; any other
          // would send the key to the vendor's own host.
          [provider.section]: {
            type: provider.section,
            api_endpoint:
              input.protocol === 'anthropic'
                ? withVersion(input.baseUrl)
                : trimSlashes(input.baseUrl),
          },
        },
      },
    },
  }
  const env: Record<string, string> = {
    [provider.variable]: keyOf(input),
    // Empty, not unset, since a value of the user's takes its sessions to its service, and with
    // none it rewrites the user's own config file while it starts.
    STAKPAK_API_KEY: '',
    STAKPAK_API_ENDPOINT: STAKPAK_NO_SERVICE,
    ...loopbackBypass(input, true),
  }
  // The keys of the providers it is not given, which it would register on their own hosts.
  for (const other of [...Object.values(STAKPAK_PROVIDERS), { variable: 'GEMINI_API_KEY' }]) {
    if (!(other.variable in env)) env[other.variable] = ''
  }
  env.OPENROUTER_API_KEY = ''
  return {
    env,
    argsBefore: [
      '--config',
      `${PRIVATE_DIR_TOKEN}/${STAKPAK_CONFIG}`,
      '--profile',
      STAKPAK_PROFILE,
    ],
    files: { [STAKPAK_CONFIG]: `${stringifyToml(config)}\n` },
  }
}

// ---------------------------------------------------------------------------------------------
// Factory Droid: a custom model in a settings file given by flag, merged over the user's for this
// process only and naming the model to start on. The model's key and header values are
// references to variables. It still needs the user's sign-in at Factory, which its server checks,
// and which this launch neither supplies nor touches. A folder's own settings are not read until
// the folder is trusted, since they could name a model of their own to start on.

const DROID_SETTINGS = 'settings.json'
const DROID_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']

function droid(input: AcpProviderLaunchInput): AcpProviderLaunch {
  let provider: string
  let baseUrl = trimSlashes(input.baseUrl)
  switch (input.protocol) {
    case 'chat':
      provider = 'generic-chat-completion-api'
      break
    case 'responses':
      provider = 'openai'
      break
    case 'anthropic':
      provider = 'anthropic'
      // It adds `/v1/messages` to the base.
      baseUrl = withoutVersion(input.baseUrl)
      break
    default:
      return unsupported(input)
  }
  const hasKey = keyed(input)
  const reference = `\${${KEY_VARIABLE}}`
  // A name no settings file of the user's or a folder's can share, since a model of the same id
  // would be replaced by theirs.
  const id = `custom:kettu-${randomBytes(4).toString('hex')}`
  const efforts = (input.efforts ?? []).filter((level) => DROID_EFFORT_LEVELS.includes(level))
  const model: Record<string, unknown> = {
    model: input.model,
    displayName: input.model,
    id,
    baseUrl,
    provider,
    // Without a key it sends no authorization, and a key-less endpoint needs none.
    ...(hasKey ? { apiKey: reference } : {}),
    // The Anthropic provider sends `x-api-key` unless told to send a bearer token.
    ...(hasKey && input.protocol === 'anthropic' && input.authKind !== 'x-api-key'
      ? { authMode: 'bearer' }
      : {}),
    ...(input.maxOutputTokens ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(input.contextWindow ? { maxContextLimit: input.contextWindow } : {}),
    ...(Object.keys(input.headers).length > 0 ? { extraHeaders: { ...input.headers } } : {}),
    ...(efforts.length > 0 ? { reasoningEffort: startingEffort(efforts) ?? efforts[0] } : {}),
  }
  return {
    env: {
      [KEY_VARIABLE]: keyOf(input),
      // Or the text of each reply leaves for Factory as a summary of the session.
      FACTORY_DISABLE_ATTENTION_PUBLISHING: '1',
      ...loopbackBypass(input),
    },
    args: [
      '--settings',
      `${PRIVATE_DIR_TOKEN}/${DROID_SETTINGS}`,
      '--require-folder-trust',
      '--no-cloud-sync',
    ],
    files: {
      [DROID_SETTINGS]: `${JSON.stringify({ model: id, customModels: [model] }, null, 2)}\n`,
    },
    acpModel: id,
  }
}

/** The launch for a harness that takes a settings file of Kettu's own, or null for any other. */
export function buildSettingsLaunch(input: AcpProviderLaunchInput): AcpProviderLaunch | null {
  switch (input.harnessId) {
    case 'qwen':
      return qwen(input)
    case 'stakpak':
      return stakpak(input)
    case 'droid':
      return droid(input)
    default:
      return null
  }
}
