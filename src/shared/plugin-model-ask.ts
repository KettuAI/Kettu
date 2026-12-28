// Shared `models.ask` capability predicate for plugin `type: "model"` settings and runtime checks.
// `models.ask` only dispatches directly to ready Model Providers (`{ provider, model }`) or falls
// back to Kettu's light model when unset (`null`); session-only harness models (`{ agent, model }`)
// are only usable by plugins that start agent sessions (`sessions.start`) without `models.ask`.

import type { PluginModelChoice } from './plugin-settings'
import { offeredProviderModels, type ModelProvider, type ProviderModel } from './providers'

/** Non-chat models (embeddings, audio, image/video generation) that cannot answer `models.ask`. */
export const NON_CHAT_MODEL_RE =
  /(?:^|[/:_.-])(?:text-embedding|embedding|embed|rerank|whisper|tts|transcribe|realtime|gpt-audio|audio-preview|gpt-3\.5-turbo-instruct|dall-e|gpt-image|chatgpt-image|imagine-image|imagine-video|image-gen|imagen|veo(?=$|[/:_.-]|\d)|moderation|omni-moderation|sora|suno|midjourney|flux|ideogram|recraft|kling(?=$|[/:_.-]|\d)|stable-diffusion|sdxl|seedream|seedance|bge-|m3e-|jina-embeddings|(?:image|video)(?=$|[/:_.-]))/i

/** Whether a model provider is enabled and has usable credentials for `models.ask`. */
export function isModelAskReadyProvider(
  provider: Pick<ModelProvider, 'disabled' | 'key' | 'authKind' | 'isLocal'>,
): boolean {
  if (provider.disabled || provider.key.unconfirmed) return false
  return provider.key.set || provider.authKind === 'none' || provider.isLocal
}

/**
 * Whether a plugin's `type: "model"` setting may offer agent-backed `{ agent, model }` choices.
 * Only plugins that request `sessions.start` without `models.ask` can consume session-only harness
 * models; plugins with `models.ask` (or without `sessions.start`) are restricted to `models.ask`.
 */
export function allowAgentModelsInPluginSetting(permissions?: readonly string[]): boolean {
  if (!permissions) return false
  return permissions.includes('sessions.start') && !permissions.includes('models.ask')
}

/** Ready providers and their chat-capable offered models usable with `models.ask`. */
export function modelAskOfferedProviders(
  providers: readonly ModelProvider[],
): { provider: ModelProvider; models: ProviderModel[] }[] {
  return providers
    .filter((provider) => isModelAskReadyProvider(provider))
    .map((provider) => ({
      provider,
      models: offeredProviderModels(provider).filter((model) => !NON_CHAT_MODEL_RE.test(model.id)),
    }))
    .filter(({ models }) => models.length > 0)
}

/** Whether a saved `PluginModelChoice` is supported under the setting's capability scope. */
export function isPluginModelChoiceSupported(
  choice: PluginModelChoice | null,
  context: {
    providers: readonly ModelProvider[]
    allowAgents: boolean
  },
): boolean {
  if (choice === null) return true
  if ('agent' in choice) return context.allowAgents
  const provider = context.providers.find((item) => item.id === choice.provider)
  if (!provider) return false
  if (!context.allowAgents) {
    if (!isModelAskReadyProvider(provider)) return false
    return offeredProviderModels(provider).some(
      (model) => model.id === choice.model && !NON_CHAT_MODEL_RE.test(model.id),
    )
  }
  return offeredProviderModels(provider).some((model) => model.id === choice.model)
}
