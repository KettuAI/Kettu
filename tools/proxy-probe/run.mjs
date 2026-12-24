// Temporary, removed before the merge. node tools/proxy-probe/run.mjs
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'vite'
const out = path.resolve('node_modules/.cache/proxy-probe')
for (const name of ['main', 'host']) {
  await build({
    configFile: false, logLevel: 'error',
    resolve: { alias: { '@shared': path.resolve('src/shared') } },
    ssr: { noExternal: true, external: ['electron'] },
    build: { ssr: `tools/proxy-probe/${name}.ts`, outDir: out, emptyOutDir: false, target: 'node22', rollupOptions: { external: ['electron'], output: { format: 'cjs', entryFileNames: `${name}.cjs`, codeSplitting: false } } },
  })
}
const electron = createRequire(import.meta.url)('electron')
const env = { ...process.env, PROBE_DATA: mkdtempSync(path.join(process.env.PROBE_TMP ?? os.tmpdir(), 'probe-')) }
env.PROBE_OUT = path.join(env.PROBE_DATA, 'said.log')
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(electron, [path.join(out, 'main.cjs'), '--use-mock-keychain'], { stdio: 'inherit', env })
child.on('exit', (code) => {
  const said = existsSync(env.PROBE_OUT) ? readFileSync(env.PROBE_OUT, 'utf8') : ''
  if (process.platform === 'win32') console.log(said)
  // Nothing said, or no last line, is no pass.
  process.exit(said.includes('ALL OK') ? (code ?? 1) : 1)
})
