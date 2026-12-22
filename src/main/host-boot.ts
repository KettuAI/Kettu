// The entry of a host process while the app has a compile cache: it turns the cache on, then loads
// the host's own module.

import { createRequire } from 'node:module'
import { startCompileCache } from './compile-cache'

const [modulePath, cacheDir] = process.argv.splice(-2)
startCompileCache(cacheDir!)
createRequire(modulePath!)(modulePath!)
