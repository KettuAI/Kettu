// The personal provider file a ZCode session on a model API reads: one provider with the endpoint,
// its key and request headers, the models it offers, and the model to start on. ZCode takes the
// key only from this file and chooses its model only by the file's default selection, so the file
// is written for the session alone, in a folder only the user can read, and removed when it ends.

import type { ProviderProtocol } from '@shared/providers'

/** How ZCode names the wire protocols it speaks; it has none for Gemini. */
export type ZCodeApiType = 'openai-chat-completions' | 'openai-responses' | 'anthropic-messages'

export const ZCODE_PROVIDER_ID = 'custom:kettu'
/** The file's name in the session's run folder. */
export const ZCODE_PROVIDER_FILE = 'provider.json'

export interface ZCodeProviderModel {
  id: string
  name: string
}

/** A model API a ZCode session runs on. */
export interface ZCodeProviderPayload {
  api: ZCodeApiType
  providerName: string
  /** Used as it is: ZCode adds only the request's own path to it. */
  baseUrl: string
  apiKey: string
  headers: Record<string, string>
  /** The model the session runs, and the ones its provider offers. */
  model: string
  models: ZCodeProviderModel[]
}

export function zcodeApiType(protocol: ProviderProtocol): ZCodeApiType | null {
  switch (protocol) {
    case 'chat':
      return 'openai-chat-completions'
    case 'responses':
      return 'openai-responses'
    case 'anthropic':
      return 'anthropic-messages'
    default:
      return null
  }
}

/** `text` with every use of `secret` taken out of it, for words that may quote a request. */
export function redactSecret(text: string, secret: string): string {
  return secret.length < 4 ? text : text.split(secret).join('***')
}

/** The file's text with `model` as the one ZCode starts on. */
export function renderZCodeProviderFile(
  payload: ZCodeProviderPayload,
  model: string = payload.model,
): string {
  const ids = [...new Set([model, ...payload.models.map((item) => item.id)])]
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: ZCODE_PROVIDER_ID,
              providerName: payload.providerName,
              config: {
                group: 'standard-personal',
                access: { type: 'api-key', apiKey: payload.apiKey },
                api: {
                  type: payload.api,
                  baseUrl: payload.baseUrl,
                  headers: payload.headers,
                },
                personalModelIds: ids,
              },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: ZCODE_PROVIDER_ID, modelId: model },
      },
    },
    null,
    2,
  )}\n`
}
