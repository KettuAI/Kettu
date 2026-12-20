// On-demand loader for KaTeX display-math validation so replies without bare-TeX candidates never
// pull KaTeX into the Markdown chunk.

export type DisplayTexValidator = (tex: string) => boolean

let loaded: DisplayTexValidator | null = null
let loading: Promise<DisplayTexValidator> | null = null

/** Returns the KaTeX display-math validator if already loaded, or `null`. */
export function loadedDisplayTexValidator(): DisplayTexValidator | null {
  return loaded
}

/** Lazily imports `tex-validate` once and caches `validateDisplayTex`. */
export function loadDisplayTexValidator(): Promise<DisplayTexValidator> {
  if (loaded) return Promise.resolve(loaded)
  loading ??= import('./tex-validate').then(
    (module) => {
      loaded = module.validateDisplayTex
      return loaded
    },
    (error: unknown) => {
      loading = null
      throw error
    },
  )
  return loading
}
