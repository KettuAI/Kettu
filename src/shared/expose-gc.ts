// V8's `gc()` for a process that gives its unused memory back. Electron hands a utility process its
// `execArgv` but applies none of V8's flags in it, so `--expose-gc` does nothing there and the
// process turns it on itself. Threads it starts afterwards have it too.

import v8 from 'node:v8'
import vm from 'node:vm'

export function exposeGc(): void {
  if (typeof globalThis.gc === 'function') return
  try {
    v8.setFlagsFromString('--expose_gc')
    const gc: unknown = vm.runInNewContext('gc')
    if (typeof gc === 'function') globalThis.gc = gc as NonNullable<typeof globalThis.gc>
  } catch {
    // Memory is then given back when V8 decides to.
  }
}
