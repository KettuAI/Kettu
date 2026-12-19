// The extension a Pi-family harness (a fork or a descendant of Pi that loads extensions with `-e`)
// is started with for a session on a model provider. It registers the providers named in the
// process's environment and deletes the variable, and does nothing else: unlike Kettu's extension
// for Pi itself it holds no MCP servers, permission gate or plan tool, which these harnesses
// have their own ways to take.

/** The variable that carries the session's providers, as a JSON list the extension consumes. */
export const PROVIDER_EXTENSION_VARIABLE = 'KETTU_MODEL_PROVIDERS'

/** The file name of the extension in the folder of the run. */
export const PROVIDER_EXTENSION_FILE = 'kettu-provider.mjs'

export const PROVIDER_EXTENSION_SOURCE = `export default function kettu(pi) {
  const raw = process.env.${PROVIDER_EXTENSION_VARIABLE}
  delete process.env.${PROVIDER_EXTENSION_VARIABLE}
  if (!raw || typeof pi.registerProvider !== 'function') return
  let providers
  try {
    providers = JSON.parse(raw)
  } catch {
    return
  }
  if (!Array.isArray(providers)) return
  for (const provider of providers) {
    if (!provider || typeof provider.providerKey !== 'string') continue
    try {
      pi.registerProvider(provider.providerKey, {
        name: provider.name,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        api: provider.api,
        ...(provider.headers && typeof provider.headers === 'object'
          ? { headers: provider.headers }
          : {}),
        models: Array.isArray(provider.models) ? provider.models : [],
      })
    } catch (error) {
      console.error('Kettu could not register provider ' + provider.providerKey + ': ' + error)
    }
  }
}
`
