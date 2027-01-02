// Runs the tests of usage, of file lists and of the search against `kettu-core` (native/core) instead of the
// TypeScript they were written for, so that both do the same: `pnpm test:core`. Each reader in
// src/agent-host/usage/readers keeps its interface and hands its scans to the program, and so does
// `FilesService` with its lists; each `ThreadStore` has the program keep the database and its search
// index, and the tests of the database itself call the program in place of `ThreadDb`.

import { dirname, resolve } from 'node:path'
import type { Plugin } from 'vite'

const READER = /[\\/]src[\\/]agent-host[\\/]usage[\\/]readers[\\/](?!index)[\w-]+\.ts$/
const WORKER = /[\\/]src[\\/]agent-host[\\/]testing[\\/]usage-worker\.ts$/
const FILES = /[\\/]src[\\/]agent-host[\\/]files\.ts$/
const THREADS = /[\\/]src[\\/]agent-host[\\/]threads[\\/]store\.ts$/
const DATABASE = resolve('src/agent-host/threads/db.ts')
/** A file as an import names it, on Windows too. */
const at = (file: string): string => resolve(file).replaceAll('\\', '/')
const EXPORTED = /^export const (\w+Reader): LogReader = /gm

export function coreInTests(): Plugin {
  const bridge = at('src/agent-host/testing/usage-core.ts')
  const filesBridge = at('src/agent-host/testing/files-core.ts')
  const program = at('src/agent-host/testing/core-program.ts')
  const database = at('src/agent-host/testing/threads-core.ts')
  return {
    name: 'kettu:test-core',
    enforce: 'pre',
    resolveId(source, importer) {
      // It waits for the program over named pipes, which Windows has none of.
      if (process.platform === 'win32' || !importer?.endsWith('.test.ts')) return null
      if (!/(^|\/)db$/.test(source) || !source.startsWith('.')) return null
      return `${resolve(dirname(importer), source)}.ts` === DATABASE ? database : null
    },
    transform(code, id) {
      if (WORKER.test(id)) {
        return `import { coreInUsageWorker } from '${bridge}'
${code.replace('export function inUsageWorker', 'function inThisThread')}
export const inUsageWorker = (file, readers = []) =>
  coreInUsageWorker(file, readers) ?? inThisThread(file, readers)
`
      }
      if (FILES.test(id)) {
        return `import { listInCore } from '${filesBridge}'
${code.replace('export class FilesService {', 'class OwnFilesService {')}
export class FilesService extends OwnFilesService {
  list(root, background) {
    return listInCore(this.deps, this.limits, root, () => super.list(root, background))
  }
}
`
      }
      if (THREADS.test(id)) {
        return `import { coreProgram } from '${program}'
${code.replace('export class ThreadStore {', 'class OwnThreadStore {')}
export class ThreadStore extends OwnThreadStore {
  constructor(options) {
    super({ core: coreProgram(), ...options })
  }
}
`
      }
      if (!READER.test(id)) return null
      const names = [...code.matchAll(EXPORTED)].map((match) => match[1]!)
      if (names.length === 0) return null
      const own = code.replace(EXPORTED, 'const own_$1: LogReader = ')
      const inside = names.reduce(
        (text, name) => text.replace(new RegExp(`(?<!own_)\\b${name}\\b`, 'g'), `own_${name}`),
        own,
      )
      const wrapped = names.map((name) => `export const ${name} = viaCore(own_${name})`)
      return `import { viaCore } from '${bridge}'\n${inside}\n${wrapped.join('\n')}\n`
    },
  }
}
