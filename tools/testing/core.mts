// Runs the tests of usage and of file lists against `kettu-core` (native/core) instead of the
// TypeScript they were written for, so that both do the same: `pnpm test:core`. Each reader in
// src/agent-host/usage/readers keeps its interface and hands its scans to the program, and so does
// `FilesService` with its lists.

import { resolve } from 'node:path'
import type { Plugin } from 'vite'

const READER = /[\\/]src[\\/]agent-host[\\/]usage[\\/]readers[\\/](?!index)[\w-]+\.ts$/
const WORKER = /[\\/]src[\\/]agent-host[\\/]testing[\\/]usage-worker\.ts$/
const FILES = /[\\/]src[\\/]agent-host[\\/]files\.ts$/
const EXPORTED = /^export const (\w+Reader): LogReader = /gm

export function coreInTests(): Plugin {
  const bridge = resolve('src/agent-host/testing/usage-core.ts')
  const filesBridge = resolve('src/agent-host/testing/files-core.ts')
  return {
    name: 'kettu:test-core',
    enforce: 'pre',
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
