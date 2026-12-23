// Bundles a script that runs first in a sandboxed document as text, for the client to write into
// that document: the sandbox shim of artifact pages, and the runtime of plugins' own pages.

import { build, type Plugin, type Rolldown } from 'vite'

/** Temporary global exposed by the bundled shim and deleted right after execution. */
export const SANDBOX_SHIM_GLOBAL = '__kettuSandboxShim'
/** The global the runtime's bundle assigns, which the written script keeps local. */
export const PLUGIN_FRAME_GLOBAL = '__kettuPluginFrame'

/** Gives the script of `entry`, which exports `start(config)`, as the text of the module `id`. */
function scriptText(name: string, id: string, global: string, entry: string): Plugin {
  const resolved = `\0${id}`
  return {
    name: `kettu:${name}`,
    resolveId(source) {
      return source === id ? resolved : null
    },
    async load(source) {
      if (source !== resolved) return null
      const built = (await build({
        configFile: false,
        logLevel: 'warn',
        publicDir: false,
        build: {
          write: false,
          minify: true,
          target: 'es2022',
          lib: { entry, formats: ['iife'], name: global },
        },
      })) as Rolldown.RolldownOutput | Rolldown.RolldownOutput[]
      const output = (Array.isArray(built) ? built[0]! : built).output[0]
      for (const module of output.moduleIds) {
        if (!module.startsWith('\0')) this.addWatchFile(module)
      }
      if (/<\/script/i.test(output.code)) throw new Error(`${name} holds "</script"`)
      return `export default ${JSON.stringify(output.code)}`
    },
  }
}

/** The bootstrap of artifact pages in hosted and relay web clients. */
export function sandboxShim(entry: string): Plugin {
  return scriptText('sandbox-shim', 'virtual:kettu-sandbox-shim', SANDBOX_SHIM_GLOBAL, entry)
}

/** What runs first in a plugin's own page. */
export function pluginFrame(entry: string): Plugin {
  return scriptText('plugin-frame', 'virtual:kettu-plugin-frame', PLUGIN_FRAME_GLOBAL, entry)
}
