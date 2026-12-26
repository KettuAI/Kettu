// The context window of a provider's model for the agent it is bound to.

import { CONTEXT_WINDOW_PRESETS, type AgentProviderBinding } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { CodexWindow } from '../codex/model-catalog'

/** What a Codex in a terminal needs for its model's window. */
export interface TerminalCodexWindow {
  /** The catalog that gives the model its window, where Codex needs one. */
  catalog: string | null
  /** Codex's own window for the model stands. */
  keepsOwn: boolean
}

/**
 * The window set for this provider in Settings. Settings offers only the presets, so any other
 * size came with an imported configuration, where it was written for the model beside it.
 */
function bindingWindow(binding: AgentProviderBinding, modelId: string): number | null {
  const size = binding.contextWindow
  if (typeof size !== 'number' || size <= 0) return null
  return CONTEXT_WINDOW_PRESETS.includes(size) ||
    !binding.mainModel ||
    binding.mainModel === modelId
    ? size
    : null
}

/** 解析生效的上下文窗口（绑定显式覆盖优先，其次取模型元数据）。 */
export function resolveBindingContextWindow(
  provider: ModelProvider,
  binding: AgentProviderBinding,
  modelId: string,
): number | null {
  const set = bindingWindow(binding, modelId)
  if (set !== null) return set
  const found = provider.models.find((m) => m.id === modelId)
  if (typeof found?.contextWindow === 'number' && found.contextWindow > 0) {
    return found.contextWindow
  }
  return null
}

/** `resolveBindingContextWindow` for Codex, with whether anyone but public data says so. */
export function codexWindow(
  provider: ModelProvider,
  binding: AgentProviderBinding,
  modelId: string,
): CodexWindow | null {
  const tokens = resolveBindingContextWindow(provider, binding, modelId)
  if (tokens === null) return null
  const chosen = bindingWindow(binding, modelId) !== null
  const filled = provider.models.find((model) => model.id === modelId)?.contextFilled === true
  return { tokens, guessed: !chosen && filled }
}
