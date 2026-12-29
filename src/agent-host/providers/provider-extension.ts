// The extension a Pi-family harness (a fork or a descendant of Pi that loads extensions with `-e`)
// is started with for a session on a model provider. It registers the providers named in the
// process's environment and deletes the variable, and does nothing else: unlike Kettu's extension
// for Pi itself it holds no MCP servers, permission gate or plan tool, which these harnesses
// have their own ways to take.
//
// OMP takes a model's thinking levels as `thinking`, whose other fields depend on the model and
// its API, so OMP's own catalog fills them in and only the levels are changed. A model the user
// listed no levels for keeps what OMP knows of it; one OMP does not know gets every level up to
// `xhigh` from it, and `max` is added here.

/** The variable that carries the session's providers, as a JSON list the extension consumes. */
export const PROVIDER_EXTENSION_VARIABLE = 'KETTU_MODEL_PROVIDERS'

/** The file name of the extension in the folder of the run. */
export const PROVIDER_EXTENSION_FILE = 'kettu-provider.mjs'

/**
 * The first major version of OMP whose catalog an extension can load (checked on 19.0.0 to
 * 19.8.11). OMP 18.4 and earlier follow an import written out in the source, even one that never
 * runs, and then no session opens, so the source below puts the name of the module together.
 */
const OMP_CATALOG_MAJOR = 19

export const PROVIDER_EXTENSION_SOURCE = `async function loadCatalog() {
  const catalog = ['@oh-my-pi', 'pi-catalog'].join('/')
  const [{ THINKING_EFFORTS }, { buildModel }] = await Promise.all([
    import(catalog + '/effort'),
    import(catalog + '/build'),
  ])
  return THINKING_EFFORTS.includes('max') ? buildModel : null
}

function ompCatalog() {
  let timer
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, 3000, null)
  })
  return Promise.race([loadCatalog().catch(() => null), late]).finally(() => clearTimeout(timer))
}

function withThinking(provider, entry, buildModel) {
  const { thinking: listed, ...model } = entry
  if (!buildModel || !model.reasoning) return model
  try {
    const { thinking } = buildModel({
      ...model,
      api: provider.api,
      provider: provider.providerKey,
      baseUrl: provider.baseUrl,
    })
    if (!thinking || !Array.isArray(thinking.efforts)) return model
    const unknown = thinking.efforts.join() === 'minimal,low,medium,high,xhigh'
    const efforts = listed ? listed.efforts : unknown ? [...thinking.efforts, 'max'] : null
    if (!efforts) return model
    const { defaultLevel, ...rest } = thinking
    return {
      ...model,
      thinking: { ...rest, efforts, ...(efforts.includes(defaultLevel) ? { defaultLevel } : {}) },
    }
  } catch {
    return model
  }
}

const CACHE_KEY = Symbol.for('kettu.modelProviders')
const FILE_KEY = import.meta.url.split('?')[0]

export default function kettu(pi) {
  const raw = process.env.${PROVIDER_EXTENSION_VARIABLE}
  delete process.env.${PROVIDER_EXTENSION_VARIABLE}
  if (typeof pi.registerProvider !== 'function') return
  let cache = globalThis[CACHE_KEY]
  if (!(cache instanceof Map)) {
    cache = new Map()
    globalThis[CACHE_KEY] = cache
  }
  let providers
  if (raw) {
    try {
      providers = JSON.parse(raw)
    } catch {
      return
    }
    if (!Array.isArray(providers)) return
    cache.set(FILE_KEY, providers)
  } else {
    providers = cache.get(FILE_KEY)
  }
  if (!Array.isArray(providers)) return
  const register = (buildModel) => {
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
          models: Array.isArray(provider.models)
            ? provider.models.map((model) => withThinking(provider, model, buildModel))
            : [],
        })
      } catch (error) {
        console.error('Kettu could not register provider ' + provider.providerKey + ': ' + error)
      }
    }
  }
  const major = Number.parseInt(String(pi.pi && pi.pi.VERSION), 10)
  if (!(major >= ${OMP_CATALOG_MAJOR})) return register(null)
  return ompCatalog().then(register)
}
`
