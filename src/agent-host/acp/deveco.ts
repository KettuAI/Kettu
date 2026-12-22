import type { SessionConfigOption } from '@agentclientprotocol/sdk/unstable'

/**
 * Whether DevEco Code has no model to run, which is how it opens a session while signed out:
 * it refuses none, lists no model, and answers a prompt with `Model not found` (0.3.1). A
 * provider of the user's own in its settings gives it models without the sign-in.
 */
export function devecoSignedOut(
  options: readonly SessionConfigOption[] | null | undefined,
): boolean {
  const model = options?.find((option) => option.category === 'model')
  return model?.type === 'select' && model.options.length === 0
}
