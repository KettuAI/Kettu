/** The settings by which Claude Code signs in: an endpoint and key, or a helper that gives one. */
const SIGN_IN_SETTINGS = ['env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'] as const
/** The user settings that define which models Claude Code offers and how it calls them. */
const MODEL_CATALOG_SETTINGS = [
  'modelPicker',
  'modelSettings',
  'availableModels',
  'modelOverrides',
  'model',
] as const
/** User settings forwarded to isolated hidden sessions (`titles`, `limits`, `sample`). */
const HIDDEN_USER_SETTINGS = [...SIGN_IN_SETTINGS, ...MODEL_CATALOG_SETTINGS] as const

function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Pick sign-in and model catalog fields from user settings for an isolated hidden session. */
export function hiddenUserSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const key of HIDDEN_USER_SETTINGS) {
    if (settings[key] !== undefined) picked[key] = settings[key]
  }
  return picked
}

/**
 * Merge forwarded user settings into `flags` without clobbering existing `flags.env` keys.
 * Must run before `providerFlagEnv` so a selected Kettu model provider always takes precedence.
 */
export function applyHiddenUserSettings(
  flags: Record<string, unknown>,
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const forwarded = hiddenUserSettings(settings)
  const existingEnv = recordValue(flags.env)
  const forwardedEnv = recordValue(forwarded.env)
  Object.assign(flags, forwarded)
  if (existingEnv && forwardedEnv) {
    flags.env = { ...existingEnv, ...forwardedEnv }
  }
  return forwarded
}
