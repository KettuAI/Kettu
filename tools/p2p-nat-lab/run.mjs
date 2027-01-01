// @ts-check
// Local Docker / Podman / native-Linux 5-netns NAT hole-punching matrix runner for Kettu's WebRTC
// P2P stack. Optional standalone developer tool; not required by `pnpm build` or `pnpm test`.
//
//   node tools/p2p-nat-lab/run.mjs [--suite all|quick|matrix|faults] [--filter <text>]
//     [--engine docker|podman|native] [--rebuild] [--json <file>]

import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

const { values } = parseArgs({
  options: {
    suite: { type: 'string', default: 'all' },
    filter: { type: 'string', default: '' },
    engine: { type: 'string', default: '' },
    rebuild: { type: 'boolean', default: false },
    json: { type: 'string', default: '' },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

if (values.help) {
  console.log(
    [
      'Usage: node tools/p2p-nat-lab/run.mjs [options]',
      '',
      'Options:',
      '  --suite all|quick|matrix|faults  Scenario set to run (default: all; quick skips 15s negative timeouts)',
      '  --filter <substring>             Run only scenarios whose name matches <substring>',
      '  --engine docker|podman|native    Runtime engine (auto-detects a running Docker or Podman daemon)',
      '  --rebuild                        Force rebuilding the Linux NAT lab container image',
      '  --json <file>                    Write full JSON results to <file>',
    ].join('\n'),
  )
  process.exit(0)
}

const labDir = import.meta.dirname
const repoRoot = path.resolve(labDir, '../..')
const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const ndcVersion = String(pkg.dependencies?.['node-datachannel'] ?? '0.33.7').replace(/^[\^~]/, '')
const imageTag = `kettu-p2p-nat-lab:ndc-${ndcVersion}`

/** @returns {'docker' | 'podman' | 'native'} */
function detectEngine() {
  if (values.engine === 'docker' || values.engine === 'podman' || values.engine === 'native') {
    return values.engine
  }
  // Prefer whichever container engine has a reachable daemon/VM right now.
  for (const candidate of /** @type {const} */ (['docker', 'podman'])) {
    const check = spawnSync(candidate, ['info'], { stdio: 'ignore', timeout: 5_000 })
    if (check.status === 0) return candidate
  }
  if (process.platform === 'linux') {
    const unshareOk = spawnSync('unshare', ['-Urn', 'true'], { stdio: 'ignore' }).status === 0
    if (unshareOk) return 'native'
  }
  console.error(
    'No running Docker or Podman engine found. Start Docker Desktop or `podman machine start` and retry.',
  )
  process.exit(2)
}

/**
 * @param {'docker' | 'podman'} engine
 * @param {string} tag
 */
function hasImage(engine, tag) {
  const args = engine === 'podman' ? ['image', 'exists', tag] : ['image', 'inspect', tag]
  return spawnSync(engine, args, { stdio: 'ignore' }).status === 0
}

const engine = detectEngine()
if (engine !== 'native' && (values.rebuild || !hasImage(engine, imageTag))) {
  console.log(`Building ${imageTag} with ${engine} (node-datachannel@${ndcVersion})...`)
  execFileSync(
    engine,
    ['build', '--build-arg', `NDC_VERSION=${ndcVersion}`, '-t', imageTag, labDir],
    { stdio: 'inherit' },
  )
}

const workDir = mkdtempSync(path.join(tmpdir(), 'kettu-p2p-nat-lab-'))
try {
  const repoNodeModules = path.join(repoRoot, 'node_modules')
  if (existsSync(repoNodeModules)) {
    symlinkSync(repoNodeModules, path.join(workDir, 'node_modules'), 'dir')
  }
  const viteModUrl = pathToFileURL(path.join(repoRoot, 'node_modules/vite/dist/node/index.js')).href
  const { build } = await import(viteModUrl)
  await build({
    configFile: false,
    logLevel: 'warn',
    plugins: [
      {
        name: 'stub-page-runtime',
        /** @param {string} id */
        resolveId(id) {
          if (id === 'virtual:kettu-page-runtime') return '\0virtual:kettu-page-runtime'
          return null
        },
        /** @param {string} id */
        load(id) {
          if (id === '\0virtual:kettu-page-runtime') {
            return 'export default ""; export const PAGE_RUNTIME = "";'
          }
          return null
        },
      },
    ],
    resolve: {
      alias: { '@shared': path.join(repoRoot, 'src/shared') },
    },
    ssr: {
      noExternal: true,
      external: ['node-datachannel', 'ws'],
    },
    build: {
      ssr: path.join(labDir, 'roles.mts'),
      outDir: workDir,
      emptyOutDir: false,
      target: 'node24',
      minify: false,
      rollupOptions: {
        external: [/^node:/, 'node-datachannel', 'ws'],
        output: { format: 'es', entryFileNames: 'lab-bundle.mjs' },
      },
    },
  })

  copyFileSync(path.join(labDir, 'container.mjs'), path.join(workDir, 'container.mjs'))
  const scriptArgs = [
    '--suite',
    values.suite ?? 'all',
    ...(values.filter ? ['--filter', values.filter] : []),
    ...(values.json
      ? ['--out', path.join(engine === 'native' ? workDir : '/opt/lab-mount', 'report.json')]
      : []),
  ]

  const run =
    engine === 'native'
      ? spawnSync(
          'unshare',
          [
            '-Urnm',
            process.execPath,
            path.join(workDir, 'container.mjs'),
            '--bundle',
            path.join(workDir, 'lab-bundle.mjs'),
            '--native',
            ...scriptArgs,
          ],
          { cwd: repoRoot, stdio: 'inherit' },
        )
      : spawnSync(
          engine,
          [
            'run',
            '--rm',
            '--privileged',
            '--network=none',
            '-v',
            `${workDir}:/opt/lab-mount`,
            imageTag,
            'node',
            '/opt/lab-mount/container.mjs',
            ...scriptArgs,
          ],
          { stdio: 'inherit' },
        )
  if (values.json) {
    const reportPath = path.join(workDir, 'report.json')
    writeFileSync(path.resolve(values.json), readFileSync(reportPath))
  }
  process.exitCode = run.status ?? 1
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
