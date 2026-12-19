// The harnesses that keep their sign-in in their own folder and take a model provider only from a
// settings file there. The session gets a mirror of the user's folder in which that one file is
// replaced by a copy with the provider added, so the sign-in stays where the harness finds it and
// the user's file is never the one it writes.

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { splitGeminiEndpoint } from '@shared/providers'
import { parse } from 'jsonc-parser'
import type { AcpProviderLaunch, AcpProviderLaunchInput } from './acp-launch'
import { KEY_VARIABLE, keyOf, keyed, requireUser, trimSlashes } from './acp-launch-common'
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
      baseUrl = `${base}/${version}`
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

export function buildMirroredLaunch(input: AcpProviderLaunchInput): AcpProviderLaunch | null {
  switch (input.harnessId) {
    case 'qoder':
      return qoder(input, QODER_EDITIONS.qoder)
    case 'qoder-cn':
      return qoder(input, QODER_EDITIONS['qoder-cn'])
    default:
      return null
  }
}
